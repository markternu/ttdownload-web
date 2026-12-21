/**
 * BT 扫货：定期扫 transmission 自己的两个目录，把"已经下载好的视频"交给
 * 归档 → 加密 → 发布流水线。与"种子超时策略"完全独立、互不干涉。
 *
 *   /var/lib/transmission/downloads    ← 下完了的（100%）
 *   /var/lib/transmission/incomplete   ← 正在下的（没 100%）
 *
 * 打包规则（用户指定，阈值默认 300MB）：
 *   downloads：
 *     · 只有 1 个文件            → 直接改名加密归档一条龙
 *     · 多个文件且全都 < 阈值     → 全部装进一个 zip，再改名加密归档
 *     · 有文件 ≥ 阈值            → 这些大文件一个一个单独走
 *     处理完（发布成功后）→ rm -rf 对应文件夹 → 再删掉 transmission 里的任务
 *   incomplete：
 *     · 只有 1 个文件 → 跳过（还没下完）
 *     · 多个文件且其中有下完的 → 下完的那些按同样规则（<阈值打包 / ≥阈值单独）交出去
 *     注意：**不动文件夹、不动 transmission 任务**（它还在下）
 *
 * 为什么不在下载完成的瞬间直接处理：用户要求"扔给 transmission 就别管它，
 * 12 小时内不干涉"。扫货是按目录独立判断的，天然不会干扰 transmission。
 */

import fs from 'node:fs';
import path from 'node:path';
import { config } from '../core/config';
import { bus } from '../core/events';
import { logger, taskLog } from '../core/logger';
import { tasksRepo, seedsRepo } from '../core/db';
import { getSettings } from './settings';
import { buildPublishUnits, extOfName } from './btSelect';
import { hidePath, hidePathDeep, hideText } from './btAnon';
import { createPublishTask } from './pipeline';
import { candidateDirs, cleanupBtTaskDirs, findSharedDirs } from './btCleanup';
import { transmissionClient } from '../modules/transmission';
import type { Task } from '../types';

interface HarvestInfo {
  dir?: string;
  torrentId?: number;
  torrentHash?: string;
  torrentName?: string;
  downloadTaskId?: number;
  files?: string[];
  /** 来自 incomplete 的交接：种子还在下 → 收尾阶段只记账，绝不删目录/删任务 */
  keepTorrent?: boolean;
}

type TaskWithPayload = Task & { payload?: Record<string, unknown> };

export interface HarvestSummary {
  downloadsScanned: number;
  incompleteScanned: number;
  published: number;
  finished: number;
  tasks: number[];
}

interface TorrentLite {
  id: number;
  name: string;
  hashString: string;
  percentDone: number;
  downloadDir: string;
  /** transmission 的 addedDate（秒）；未知为 0 */
  addedDate: number;
  files: { name: string; length: number; bytesCompleted: number }[];
}

const VIDEO_EXT = new Set(config.videoExts.map((e) => e.toLowerCase()));

function isVideo(name: string): boolean {
  return VIDEO_EXT.has(extOfName(name));
}

function sizeOf(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

function baseName(p: string): string {
  return path.basename(p).replace(/\.[^.]+$/, '');
}

/** 列出 transmission 里所有种子（读操作，不影响它们） */
async function listTorrents(): Promise<TorrentLite[]> {
  try {
    const client = transmissionClient();
    if (!(await client.ping())) return [];
    const info = await client.call<{ torrents: Record<string, unknown>[] }>('torrent-get', {
      fields: ['id', 'name', 'hashString', 'percentDone', 'downloadDir', 'files', 'addedDate'],
    });
    return (info.torrents ?? []).map((t) => ({
      id: Number(t.id ?? 0),
      name: String(t.name ?? ''),
      hashString: String(t.hashString ?? ''),
      percentDone: Number(t.percentDone ?? 0),
      downloadDir: String(t.downloadDir ?? ''),
      addedDate: Number(t.addedDate ?? 0) || 0,
      files: Array.isArray(t.files)
        ? (t.files as Record<string, unknown>[]).map((f) => ({
            name: String(f.name ?? ''),
            length: Number(f.length ?? 0),
            bytesCompleted: Number(f.bytesCompleted ?? 0),
          }))
        : [],
    }));
  } catch (e) {
    logger.child('bt-harvest').warn(`读取 transmission 清单失败：${(e as Error).message}`);
    return [];
  }
}

/** 递归收集一个目录里的普通文件（只一层层往下，不跟符号链接） */
function collectFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile()) out.push(p);
    }
  };
  walk(dir, 0);
  return out;
}

/**
 * 把"已经从 incomplete 里交出去"的文件在 transmission 里标成 unwanted。
 *
 * 为什么必须做：这些文件马上会被归档搬走/重命名，transmission 发现文件缺失会**重新下载**，
 * 于是重复占空间带宽，而且下一轮扫货又会把它们当"新下完的"再发布一次。
 * 只动勾选、不动任务、不动目录（种子该下的其它文件继续下）。
 */
async function markFilesUnwanted(torrent: TorrentLite, dir: string, files: string[]): Promise<void> {
  const wanted = new Set(files.map((f) => path.resolve(f)));
  const idx: number[] = [];
  for (let i = 0; i < torrent.files.length; i += 1) {
    const rel = String(torrent.files[i]?.name ?? '');
    if (!rel) continue;
    if (wanted.has(path.resolve(path.join(dir, rel)))) idx.push(i);
  }
  if (!idx.length) return;
  try {
    const client = transmissionClient();
    if (!(await client.ping())) return;
    await client.call('torrent-set', { ids: [torrent.id], 'files-unwanted': idx }).catch(() => undefined);
    logger.child('bt-harvest').mark('BT_HARVEST', `已把 ${idx.length} 个已取走的文件在 transmission 里标为不再下载（防止重复下载）`, {
      torrentId: torrent.id,
      fileCount: idx.length,
    });
  } catch (e) {
    logger.child('bt-harvest').warn(`标记 unwanted 失败（不影响已交接的货）：${hideText((e as Error).message)}`);
  }
}

/** 找到这个种子对应的"下载任务"（还在下载区的） */
function findDownloadTask(torrentId: number): TaskWithPayload | undefined {
  return (tasksRepo.list({ modules: ['transmission'], statuses: ['waiting', 'parsing', 'downloading', 'paused'], pageSize: 500 }).items as TaskWithPayload[])
    .find((t) => Number((t.payload ?? {}).torrentId ?? 0) === torrentId);
}

/**
 * 下载已经 100%、货物交给归档任务之后，把**下载任务**标成 completed。
 *
 * 真机 bug（用户报）：任务页里一堆"进度 100% 但状态还是下载中"。
 * 根因：BT 的完成判定由扫货负责，扫货只建**归档任务**，原来的下载任务要等到
 * 整个归档→加密→发布→收尾全做完才被置 completed；中间这段时间它一直挂着
 * "下载中 100%"，看起来就像卡死。现在一交给归档任务就标完成 ——
 * 下载确实已经完成了，后面的归档发布是另一个任务，会显示在「归档发布」里。
 */
function markDownloadCompleted(taskId: number, note: string): void {
  const t = tasksRepo.get(taskId);
  if (!t || t.status === 'completed') return;
  tasksRepo.update(taskId, {
    status: 'completed',
    progress: 100,
    speedBps: 0,
    finishedAt: new Date().toISOString(),
    error: null,
  });
  taskLog(taskId).mark('BT_HARVEST', note);
  const updated = tasksRepo.get(taskId);
  if (updated) bus.emitTask(updated);
}

/** 已经有发布任务在处理的文件（防止每个 tick 重复交同一个文件） */
function filesInFlight(): Set<string> {
  const out = new Set<string>();
  const active = tasksRepo.list({ statuses: ['waiting', 'parsing', 'downloading', 'archiving', 'encrypting', 'paused'], pageSize: 500 }).items as TaskWithPayload[];
  for (const t of active) {
    const paths = Array.isArray((t.payload ?? {}).downloadedPaths) ? ((t.payload ?? {}).downloadedPaths as string[]) : [];
    for (const f of paths) out.add(path.resolve(String(f)));
  }
  return out;
}

/**
 * **已经交出去过**的文件（含已经发布完成的任务）。
 *
 * 为什么不能只看 filesInFlight：发布任务一旦 completed 就不在 in-flight 里了，
 * 而 incomplete 分支的源文件是**留在原地**的（我们不删还在下的目录）——
 * 只要 `downloadTask` 找不到（任务被界面删掉、种子是外部直接加进 transmission、
 * 同名种子匹配到别的任务），每个 tick 都会把同一批文件重新发布一遍（重复成品 + 重复占空间）。
 * 所以这里按"所有任务 payload.harvest.files"做文件级账本，谁交过就记谁。
 */
function filesAlreadyHandedOff(): Set<string> {
  const out = new Set<string>();
  for (const statuses of [
    ['waiting', 'parsing', 'downloading', 'paused', 'archiving', 'encrypting'],
    ['completed', 'failed', 'cancelled'],
  ]) {
    const items = tasksRepo.list({ statuses: statuses as never, pageSize: 500 }).items as TaskWithPayload[];
    for (const t of items) {
      const h = (t.payload ?? {}).harvest as HarvestInfo | undefined;
      for (const f of h?.files ?? []) out.add(path.resolve(String(f)));
    }
  }
  return out;
}

/** 这个目录是不是已经有发布任务在处理了（防止每个 tick 重复建任务） */
function alreadyHarvesting(dir: string): boolean {
  const tasks = tasksRepo.list({ statuses: ['waiting', 'parsing', 'downloading', 'archiving', 'encrypting', 'paused'], pageSize: 500 }).items as TaskWithPayload[];
  if (tasks.some((t) => ((t.payload ?? {}).harvest as HarvestInfo | undefined)?.dir === dir)) return true;
  // 已经发布完、但还没做收尾（harvestDone）的也算 —— 中间可能隔着一次重启，
  // 这时源文件还在目录里，不能再建一个任务。
  const done = tasksRepo.list({ statuses: ['completed'], pageSize: 500 }).items as TaskWithPayload[];
  return done.some((t) => {
    const p = t.payload ?? {};
    const h = p.harvest as HarvestInfo | undefined;
    return h?.dir === dir && !p.harvestDone;
  });
}

/**
 * 扫一轮。
 * @param dryRun 只报告不落库（给"预览"用）
 */
/**
 * **历史对齐**：transmission 里已经没有对应网页任务的"孤儿种子" → 删掉（连同本地数据）。
 *
 * 用户场景：以前在网页里删了 BT 任务，但 transmission(9091) 里还留着（不管什么状态）。
 * 这里按"有没有任何任务引用这个种子"判断：
 *   · 下载任务：payload.torrentId / payload.btHash
 *   · 发布任务：payload.harvest.torrentId / torrentHash
 *   · 归档已完成（completed + harvestDone）的发布任务不再算引用 —— 那种情况种子本该早删了，
 *     还留着就是历史遗留，清掉。
 * 安全阀门：种子 addedDate 不足 5 分钟的跳过（避免和刚 torrent-add、还没来得及写库的任务抢）。
 * 想关掉：环境变量 BT_ORPHAN_SWEEP=0。
 */
export async function sweepOrphanTorrents(): Promise<number> {
  if (String(process.env.BT_ORPHAN_SWEEP ?? '1') === '0') return 0;
  const torrents = await listTorrents();
  if (!torrents.length) return 0;
  const referenced = new Set<string>();
  const all = tasksRepo.list({ pageSize: 1000 }).items as TaskWithPayload[];
  for (const t of all) {
    const p = (t.payload ?? {}) as Record<string, unknown>;
    if (p.torrentId) referenced.add(String(p.torrentId));
    if (p.btHash) referenced.add(String(p.btHash));
    const h = p.harvest as Record<string, unknown> | undefined;
    if (h) {
      const done = (t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled') && Boolean(h.harvestDone);
      if (!done) {
        if (h.torrentId) referenced.add(String(h.torrentId));
        if (h.torrentHash) referenced.add(String(h.torrentHash));
      }
    }
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const orphans = torrents.filter((t) => {
    if (referenced.has(String(t.id))) return false;
    if (t.hashString && referenced.has(t.hashString)) return false;
    if (t.addedDate && nowSec - t.addedDate < 300) return false;
    return true;
  });
  if (!orphans.length) return 0;
  try {
    const client = transmissionClient();
    if (!(await client.ping())) return 0;
    const ids = orphans.map((t) => t.id);
    await client.call('torrent-remove', { ids, 'delete-local-data': true }).catch(() => undefined);
    logger.child('bt-harvest').mark('BT_HARVEST', `历史对齐：transmission 里有 ${ids.length} 个没有对应网页任务的孤儿种子，已删除`, {
      count: ids.length,
    });
    return ids.length;
  } catch (e) {
    logger.child('bt-harvest').warn(`历史对齐：清理孤儿种子失败：${(e as Error).message}`);
    return 0;
  }
}

export async function btHarvestTick({ dryRun = false } = {}): Promise<HarvestSummary> {
  const settings = getSettings();
  const maxSmall = Math.max(0, Number(settings.btSelect.smallFileMaxBytes) || 0);
  const summary: HarvestSummary = { downloadsScanned: 0, incompleteScanned: 0, published: 0, finished: 0, tasks: [] };

  const torrents = await listTorrents();
  const byName = new Map<string, TorrentLite>();
  for (const t of torrents) byName.set(t.name, t);

  // ---------- ① 完成目录 ----------
  const completeDir = config.dirs.btDownload;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(completeDir, { withFileTypes: true });
  } catch (e) {
    logger.child('bt-harvest').warn(`读不到完成目录 ${completeDir}：${(e as Error).message}`);
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const abs = path.join(completeDir, entry.name);
    summary.downloadsScanned += 1;
    if (alreadyHarvesting(abs)) continue;

    const torrent = byName.get(entry.name);
    // ⚠️ 种子还没下完（percentDone < 1）时，完成目录里出现的只是"下了一半的文件"
    //    （transmission 关闭 incomplete-dir 时就是这种情况）。绝不能扫货，更不能把
    //    下载任务标成 100% —— 否则网页显示 100%、transmission 里其实还在下。
    if (torrent && torrent.percentDone < 1) continue;
    const all = entry.isDirectory() ? collectFiles(abs) : [abs];
    const inflightDone = filesInFlight();
    const videos = all.filter((f) => isVideo(f) && sizeOf(f) > 0 && !inflightDone.has(path.resolve(f)));
    // 这个种子对应的下载任务（用于收尾、以及"下载完成"的状态标记）
    const downloadTask = torrent ? findDownloadTask(torrent.id) : undefined;
    if (!videos.length) {
      // 没有可发布的视频（音频/文本/压缩包，或文件已被别的任务处理过）：
      // 种子已经 100% 的话，别让下载任务永远挂在"下载中" —— 标完成并说明原因。
      if (torrent && torrent.percentDone >= 1 && downloadTask) {
        markDownloadCompleted(Number(downloadTask.id), '没有可发布的视频文件，下载已完成（不再计入"下载中"）');
        summary.finished += 1;
      }
      continue;
    }

    const units = buildPublishUnits(videos, maxSmall, sizeOf, baseName, entry.name);

    // ⚠️ 一个目录只建**一个**任务（带多个成品单元）。若拆成多个任务，
    //    先完成的那个会在收尾时把目录删掉，正在打包的那个源文件就没了。
    const totalBytes = units.reduce((sum, u) => sum + u.files.reduce((a, f) => a + sizeOf(f), 0), 0);
    if (dryRun) {
      summary.published += units.length;
      continue;
    }
    const id = createPublishTask({
      module: 'transmission',
      title: entry.name,
      platform: 'BT',
      files: videos,
      originalName: entry.name,
      sizeBytes: totalBytes,
      parentTaskId: downloadTask ? Number(downloadTask.id) : 0,
      units,
      harvest: {
        dir: abs,
        torrentId: torrent?.id,
        torrentHash: torrent?.hashString,
        torrentName: entry.name,
        downloadTaskId: downloadTask ? Number(downloadTask.id) : undefined,
        files: videos,
      },
    });
    summary.published += units.length;
    summary.tasks.push(id);
    // 下载已完成、货已交给归档任务 → 立刻把下载任务标完成，别让它继续显示"下载中 100%"
    if (downloadTask) markDownloadCompleted(Number(downloadTask.id), '下载已完成，已交给归档任务（后续在「归档发布」里看）');
    // ⚠️ entry.name 就是种子名 / 内容文件夹名 → 日志只记目录（hidePath 隐藏最后一段）
    logger.child('bt-harvest').mark('BT_HARVEST',
      `扫到货（${hidePath(abs)}）：${videos.length} 个视频 / ${units.length} 个成品（${(totalBytes / 1024 ** 2).toFixed(1)}MB）→ 任务 #${id}`, {
        torrentId: torrent?.id,
        videoCount: videos.length,
        unitSizes: units.map((u) => u.files.length),
        totalBytes,
      });
  }

  // ---------- ② incomplete 目录（只取已经下完的文件，绝不动任务和目录） ----------
  const incompleteDir = config.transmissionIncompleteDir;
  let incEntries: fs.Dirent[] = [];
  try {
    incEntries = fs.readdirSync(incompleteDir, { withFileTypes: true });
  } catch {
    /* 目录不存在就算了 */
  }
  for (const entry of incEntries) {
    if (entry.name.startsWith('.')) continue;
    const abs = path.join(incompleteDir, entry.name);
    summary.incompleteScanned += 1;
    const torrent = byName.get(entry.name);
    if (!torrent) continue;
    const all = entry.isDirectory() ? collectFiles(abs) : [abs];
    // 只有一个文件 → 跳过（还没下完，用户明确要求）
    if (all.length <= 1) continue;

    const doneVideos = torrent.files
      .filter((f) => isVideo(f.name) && f.length > 0 && f.bytesCompleted >= f.length)
      .map((f) => path.join(abs, f.name))
      .filter((p) => fs.existsSync(p) && sizeOf(p) > 0);
    if (!doneVideos.length) continue;

    // 已经交出去过的文件不再重复交（下载任务的 harvestedFiles + 全量文件级账本 + 在飞的）
    const downloadTask = (tasksRepo.list({ modules: ['transmission'], statuses: ['waiting', 'parsing', 'downloading', 'paused'], pageSize: 500 }).items as TaskWithPayload[])
      .find((t) => Number((t.payload ?? {}).torrentId ?? 0) === torrent.id);
    const doneList = downloadTask && Array.isArray((downloadTask.payload ?? {}).harvestedFiles)
      ? ((downloadTask.payload ?? {}).harvestedFiles as string[])
      : [];
    const inflight = filesInFlight();
    const handedOff = filesAlreadyHandedOff();
    const fresh = doneVideos.filter(
      (p) => !doneList.includes(p) && !inflight.has(path.resolve(p)) && !handedOff.has(path.resolve(p)),
    );
    if (!fresh.length) continue;

    // 交接前先在 transmission 里把这些文件标成 unwanted：
    // 否则归档把它们搬走/重命名后，transmission 会认为文件缺失而**重新下载**一遍
    // （重复占空间与带宽，而且下次扫货又会把它们当成"新下完的"再发布一次）。
    await markFilesUnwanted(torrent, abs, fresh);

    const units = buildPublishUnits(fresh, maxSmall, sizeOf, baseName, entry.name);
    for (const u of units) {
      if (dryRun) {
        summary.published += 1;
        continue;
      }
      const sizeBytes = u.files.reduce((sum, f) => sum + sizeOf(f), 0);
      const id = createPublishTask({
        module: 'transmission',
        title: u.files.length > 1 ? `${entry.name}（已下完${u.files.length}个）` : baseName(u.files[0]),
        platform: 'BT',
        files: u.files,
        originalName: u.name,
        sizeBytes,
        parentTaskId: downloadTask ? Number(downloadTask.id) : 0,
        harvest: {
          // incomplete：**绝不能删目录、绝不能删 transmission 任务**（它还在下）。
          // keepTorrent 就是给收尾阶段（③）看的：它只做记账，不做任何清理。
          keepTorrent: true,
          torrentId: torrent.id,
          torrentHash: torrent.hashString,
          torrentName: entry.name,
          downloadTaskId: downloadTask ? Number(downloadTask.id) : undefined,
          files: u.files,
        },
      });
      summary.published += 1;
      summary.tasks.push(id);
      logger.child('bt-harvest').mark('BT_HARVEST',
        `incomplete 里发现已下完的视频（${hidePath(abs)}）：${u.files.length} 个文件 → 任务 #${id}（不动目录与任务）`);
    }
    if (downloadTask) {
      const prev = (downloadTask.payload ?? {}) as Record<string, unknown>;
      tasksRepo.update(Number(downloadTask.id), {
        payload: { ...prev, harvestedFiles: [...doneList, ...fresh] },
      });
    }
  }

  // ---------- ③ 收尾：已发布成功的货 → 删文件夹 + 删 transmission 任务 ----------
  const published = tasksRepo.list({ statuses: ['completed'], pageSize: 500 }).items as TaskWithPayload[];
  for (const t of published) {
    const h = (t.payload ?? {}).harvest as HarvestInfo | undefined;
    if (!h || (t.payload ?? {}).harvestDone) continue;
    if (dryRun) {
      summary.finished += 1;
      continue;
    }

    // 3-0) 来自 incomplete 的交接：只记账，**一个字节都不动**
    //      （种子还在下、目录还是它的，删任务等于把还没下完的种子干掉）
    if (h.keepTorrent) {
      tasksRepo.update(t.id, { payload: { ...((t.payload ?? {}) as Record<string, unknown>), harvestDone: true } });
      continue;
    }

    // 3-0b) 目录还有别的扫货任务在处理 → 整块推迟，**不能置 harvestDone**
    //       （否则 transmission 任务被删了、目录却永远留在磁盘上没人管）
    const dirBusy = h.dir
      ? (tasksRepo.list({ statuses: ['waiting', 'parsing', 'downloading', 'archiving', 'encrypting', 'paused'], pageSize: 500 }).items as TaskWithPayload[])
          .some((x) => Number(x.id) !== Number(t.id) && ((x.payload ?? {}).harvest as HarvestInfo | undefined)?.dir === h.dir)
      : false;
    if (h.dir && dirBusy) {
      logger.child('bt-harvest').mark('BT_HARVEST', `还有别的扫货任务在处理 ${hidePath(h.dir)}，本次不清理（下轮再说）`);
      continue;
    }

    summary.finished += 1;

    // 3a) 先删 transmission 任务（否则文件没了它会重新校验/重下），并**确认真的删掉了**
    //     （用户要求两边对齐：9091 那边不许还留着这个种子；没删掉就下一轮再试）
    let torrentGone = true;
    if (h.torrentId || h.torrentHash) {
      try {
        const client = transmissionClient();
        if (await client.ping()) {
          const ids: (number | string)[] = h.torrentId ? [h.torrentId] : [String(h.torrentHash)];
          await client.call('torrent-remove', { ids, 'delete-local-data': false }).catch(() => undefined);
          const check = await client
            .call<{ torrents?: { id: number }[] }>('torrent-get', { ids, fields: ['id'] })
            .catch(() => null);
          const remaining = check?.torrents?.length ?? 0;
          if (remaining > 0) {
            torrentGone = false;
            logger.child('bt-harvest').warn(
              `transmission 里该种子还在（${remaining} 个），本轮不清理、下一轮再删：${hidePathDeep(h.torrentName ?? h.torrentHash ?? '')}`,
              { ids },
            );
          } else {
            // torrentName 可能是异常/多段的名字 → 用深层隐藏，别只砍最后一段
            logger.child('bt-harvest').mark('BT_HARVEST', `已从 transmission 移除任务：${hidePathDeep(h.torrentName ?? h.torrentHash ?? '')}`, { ids });
          }
        } else {
          torrentGone = false;
          logger.child('bt-harvest').warn('transmission RPC 不可用，本轮不清理（下一轮再删种子/目录）');
        }
      } catch (e) {
        torrentGone = false;
        logger.child('bt-harvest').warn(`移除 transmission 任务失败：${hideText((e as Error).message)}`);
      }
    }
    if (!torrentGone) continue; // 种子还没删掉 → 不删目录、不置 harvestDone，下一轮重试

    // 3b) 再删掉对应的文件夹（只删这一个种子自己的目录，走白名单安全检查）
    //     "目录还有别的任务在用"的情况已经在 3-0b 提前挡掉了
    if (h.dir) {
      const freed = cleanupBtTaskDirs(t as Task, h.torrentName ?? path.basename(h.dir), 'bt-harvest', h.dir ? [h.dir] : []);
      logger.child('bt-harvest').mark('BT_HARVEST',
        `扫货完成，已清理 ${hidePath(h.dir)}${freed ? `（释放 ${(freed / 1024 ** 2).toFixed(1)}MB）` : ''}`, { freedBytes: freed });
      if (freed > 0) bus.emitSpaceFreed({ bytes: freed, reason: 'bt-harvest', detail: { taskId: t.id } });
    }

    // 3c) 下载任务收尾：用户要求**下载完成 + 加密归档完**之后，BT 下载任务直接删掉
    //     （transmission 里的种子在 3a 已确认删除；这里删网页这边的任务记录）
    if (h.downloadTaskId) {
      const dt = tasksRepo.get(Number(h.downloadTaskId)) as TaskWithPayload | null;
      const tor = dt ? torrents.find((t) => t.id === Number(((dt.payload ?? {}) as Record<string, unknown>).torrentId ?? 0)) : undefined;
      if (dt && tor && tor.percentDone < 1) {
        // 种子还在下：绝不能删任务/标 100%（网页会假 100%，transmission 里却没下完）
        taskLog(Number(h.downloadTaskId)).warn('种子仍在下载中（percentDone<1），暂不收尾下载任务');
      } else if (dt) {
        // 种子记录也要收尾：以前只写 queued/downloading/failed，'done' 从来没被写过，
        // 界面上种子永远显示"下载中"、按钮永久禁用。
        const seedId = Number((dt.payload ?? {}).seedId ?? 0);
        if (seedId) seedsRepo.update(seedId, { status: 'done' });
        tasksRepo.delete(Number(h.downloadTaskId));
        bus.emit('task', { id: Number(h.downloadTaskId), deleted: true });
        logger.child('bt-harvest').mark(
          'BT_HARVEST',
          `归档完成：BT 下载任务 #${dt.id} 已删除（transmission 种子也已移除）`,
          { taskId: dt.id },
        );
      }
    }

    // 目录还在时，先分清是「删失败了」还是「被别的种子共用、安全起见没删」：
    // 后者不是失败 —— 剩下的文件属于另一个种子，由对方收尾时再删；这里必须置 harvestDone，
    // 否则 alreadyHarvesting() 会一直把目录当成"正在被处理"，另一个种子的货永远扫不到 → 死锁
    // （线上真实卡住：两个种子同目录，A 100% 收尾被 B 挡住、B 又被 A 的 harvestDone=false 挡住）。
    if (h.dir && fs.existsSync(h.dir)) {
      const sharedNow = findSharedDirs(
        t as Task,
        candidateDirs(t as Task, h.torrentName ?? path.basename(h.dir)),
      );
      if (sharedNow.has(h.dir)) {
        logger.child('bt-harvest').mark('BT_HARVEST',
          `目录被其它种子共用，本任务收尾完成，剩余由对方清理：${hidePath(h.dir)}`);
        tasksRepo.update(t.id, { payload: { ...((t.payload ?? {}) as Record<string, unknown>), harvestDone: true } });
        continue;
      }
      logger.child('bt-harvest').warn(`目录还没能删掉（${hidePath(h.dir)}），保留收尾标记等下一轮重试`);
      continue;
    }
    tasksRepo.update(t.id, { payload: { ...((t.payload ?? {}) as Record<string, unknown>), harvestDone: true } });
  }

  // ---------- ③ 收尾：下载已 100% 且货物已交给归档任务 → 下载任务标完成 ----------
  // 这条同时修**历史遗留**：修复前就卡在「下载中 100%」的任务，升级后下一轮扫货就会归位。
  if (!dryRun) {
    const active = tasksRepo.list({ modules: ['transmission'], statuses: ['waiting', 'parsing', 'downloading', 'paused'], pageSize: 500 })
      .items as TaskWithPayload[];
    const publishTasks = tasksRepo.list({
      statuses: ['waiting', 'parsing', 'downloading', 'archiving', 'encrypting', 'completed'],
      pageSize: 1000,
    }).items as TaskWithPayload[];
    const torrentById = new Map(torrents.map((t) => [t.id, t]));
    for (const dt of active) {
      const tid = Number((dt.payload ?? {}).torrentId ?? 0);
      if (!tid) continue;
      const tor = torrentById.get(tid);
      if (!tor || tor.percentDone < 1) continue;
      const handled = publishTasks.some(
        (pt) => Number(((pt.payload ?? {}).harvest as HarvestInfo | undefined)?.torrentId ?? 0) === tid,
      );
      if (handled) {
        markDownloadCompleted(Number(dt.id), '下载已完成，货物已交给归档任务（历史遗留任务归位）');
      }
    }
  }

  // ---------- ⑤ 自愈：网页显示 completed/100%，但 transmission 里其实还没下完 ----------
  // 历史遗留（修复前扫货误判）任务：下载任务已被标 completed，但种子 percentDone < 1。
  // 这里把它退回 downloading 并用 transmission 的真实进度覆盖，否则网页会一直假 100%。
  if (!dryRun) {
    const torrentById = new Map(torrents.map((t) => [t.id, t]));
    const completed = tasksRepo.list({ modules: ['transmission'], statuses: ['completed'], pageSize: 500 })
      .items as TaskWithPayload[];
    for (const dt of completed) {
      const tid = Number((dt.payload ?? {}).torrentId ?? 0);
      if (!tid) continue;
      const tor = torrentById.get(tid);
      if (!tor || tor.percentDone >= 1) continue;
      const realProgress = Math.min(99.9, Math.max(0, tor.percentDone * 100));
      tasksRepo.update(dt.id, {
        status: 'downloading',
        progress: realProgress,
        speedBps: 0,
        finishedAt: null,
        error: null,
        payload: {
          ...((dt.payload ?? {}) as Record<string, unknown>),
          btLastProgress: realProgress,
          btLastCheckAt: new Date().toISOString(),
          harvestedAt: null,
        },
      });
      const seedId = Number((dt.payload ?? {}).seedId ?? 0);
      if (seedId) seedsRepo.update(seedId, { status: 'downloading' });
      taskLog(dt.id).warn(
        `自愈：transmission 显示该种子只有 ${realProgress.toFixed(1)}%（未下完），任务从 completed 退回 downloading；等真正下完再扫货`,
      );
      logger.child('bt-harvest').mark('BT_HARVEST',
        `自愈假完成：任务 #${dt.id} 退回 downloading（transmission ${realProgress.toFixed(1)}%）`, { taskId: dt.id });
    }
    // 4b) 历史 createPublishTask 把「刚开始归档」的任务写成 progress=100 →
    //     还在归档/加密的任务显示 100% 一律归零（已完成的不动）
    const inFlight = tasksRepo.list({ statuses: ['archiving', 'encrypting'], pageSize: 500 }).items;
    for (const t of inFlight) {
      if (Number(t.progress) >= 100) {
        tasksRepo.update(t.id, { progress: 0 });
        logger.child('bt-harvest').mark('BT_HARVEST', `自愈假进度：归档/加密中的任务 #${t.id} 进度从 100 归零`);
      }
    }
  }

  // ---------- ⑥ 历史对齐：删掉 transmission 里没有对应网页任务的孤儿种子 ----------
  if (!dryRun) {
    try {
      await sweepOrphanTorrents();
    } catch (e) {
      logger.child('bt-harvest').warn(`历史对齐异常：${(e as Error).message}`);
    }
  }

  return summary;
}

let timer: NodeJS.Timeout | null = null;

export function startBtHarvestWorker(): void {
  if (timer) return;
  const everyMs = Math.max(30_000, Number(process.env.BT_HARVEST_INTERVAL_MS ?? 120_000));
  timer = setInterval(() => {
    btHarvestTick().catch((e) => logger.child('bt-harvest').error(`[MARK:ERROR] 扫货异常: ${(e as Error).message}`));
  }, everyMs);
  logger.mark('BOOT', `BT 扫货已启动（每 ${Math.round(everyMs / 1000)} 秒扫一次 ${config.dirs.btDownload} 与 ${config.transmissionIncompleteDir}）`);
}

export function stopBtHarvestWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
