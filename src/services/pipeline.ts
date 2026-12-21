import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../core/config';
import { bus } from '../core/events';
import { filesRepo, tasksRepo } from '../core/db';
import { logger, taskLog } from '../core/logger';
import { archiveTaskFiles, moveWithDedup } from './archive';
import { normalizeVideosForArchive } from './media';
import { copyFileAtomic, usbTargetDirAsync, workDirs } from './usbMount';
import { encryptFile, stripExtension } from './crypto';
import { encryptPassword, getSettings } from './settings';
import { cleanupBtTaskDirs } from './btCleanup';
import { HIDDEN_NAME, hidePath } from './btAnon';
import type { ModuleId, Task } from '../types';

/**
 * 归档 → 加密 → 发布 流水线（消费者目录）。
 * 由任务状态驱动（archiving / encrypting），保证服务重启后可继续。
 */

/** 空间不足 / U盘被拔 / 只读等"可恢复"错误：遇到这些不该判失败，保持原状态等下轮重试 */
function isRecoverableSpaceError(msg: string): boolean {
  return /ENOSPC|EROFS|EIO|ENXIO|ENODEV|no space|Input\/output|No such file|read-only/i.test(msg ?? '');
}

let timer: NodeJS.Timeout | null = null;
let running = false;

/**
 * 发布单元：一个单元 = 一个成品（归档 → 加密 → 消费者目录 → 安卓取走）。
 * 一个 BT 任务可以拆成多个单元（大视频各自一个），也可以只有一个（小文件合成一个 zip）。
 */
interface PublishUnit {
  files: string[];
  /** 成品名（归档时的 originalName） */
  name: string;
  archivePath?: string;
  publishedName?: string;
  originalName?: string;
  archiveSize?: number;
  /** 归档产物的封装格式（ZIP / MP4 / MKV …） */
  container?: string;
  fileId?: number;
}

function payloadOf(task: Task & { payload?: Record<string, unknown> }): Record<string, unknown> {
  return task.payload ?? {};
}

/** 取出任务的发布单元；老任务（没有 publishUnits）按"全部文件一个单元"处理 */
function unitsOf(task: Task & { payload?: Record<string, unknown> }): PublishUnit[] {
  const payload = payloadOf(task);
  const arr = Array.isArray(payload.publishUnits) ? (payload.publishUnits as PublishUnit[]) : null;
  if (arr && arr.length) return arr.map((u) => ({ ...u, files: Array.isArray(u.files) ? u.files : [] }));
  const files = Array.isArray(payload.downloadedPaths) ? (payload.downloadedPaths as string[]) : [];
  const originalName = String(payload.originalName ?? task.title ?? `task_${task.id}`);
  return files.length ? [{ files, name: originalName }] : [];
}

/** 归档：把模块下载好的文件移到 downd_ok_p2（打包/命名/V-L-T 标记） */
/**
 * 加密归档**之前**：如果 U 盘插着，先把**没有加密的原始文件**拷贝一份到 U 盘
 * （目录：<U盘>/ttdownload/原始未加密/，同名同大小则跳过）。
 * 用户要求：万一加密/归档出问题，U 盘上还能拿到原始文件。
 * 备份失败不阻断流水线（只记警告），避免 U 盘抖动把正常归档卡死。
 */
export async function backupPlainToDir(files: string[], name: string, dir: string): Promise<{ copied: number; bytes: number }> {
  let copied = 0;
  let bytes = 0;
  for (const f of files) {
    try {
      let srcSize = 0;
      try {
        srcSize = (await fs.promises.stat(f)).size;
      } catch {
        continue;
      }
      const dst = path.join(dir, path.basename(f));
      try {
        const st = await fs.promises.stat(dst);
        if (st.isFile() && st.size === srcSize) continue; // 已经备份过
      } catch {
        /* 还没备份 */
      }
      await copyFileAtomic(f, dst);
      copied += 1;
      bytes += srcSize;
    } catch (e) {
      logger.child('pipeline').warn(`[MARK:ARCHIVE] 备份未加密原始文件到 U 盘失败（不阻断归档）：${(e as Error).message}`);
    }
  }
  if (copied > 0) {
    logger.child('pipeline').mark('ARCHIVE', `已把未加密原始文件备份到 U 盘：${name}（${copied} 个 / ${(bytes / 1024 ** 2).toFixed(1)}MB）`, {
      copied,
      bytes,
    });
  }
  return { copied, bytes };
}

async function backupPlainToUsb(files: string[], name: string): Promise<void> {
  // U 盘只做"拷贝目的地"：挂载点必须真的在（否则 /mnt/usb 只是 SD 上的普通目录）
  const dir = await usbTargetDirAsync('原始未加密');
  if (!dir) return;
  await backupPlainToDir(files, name, dir);
}

async function processArchiving(): Promise<void> {
  const list = tasksRepo.byStatus(['archiving']) as (Task & { payload?: Record<string, unknown> })[];
  for (const task of list) {
    const payload = payloadOf(task);
    const units = unitsOf(task);
    if (!units.length) {
      tasksRepo.update(task.id, { status: 'failed', error: '归档失败: 没有可归档的文件' });
      bus.emitTask(tasksRepo.get(task.id));
      continue;
    }
    let failed: string | null = null;
    const isBt = task.module === 'transmission';
    for (const u of units) {
      // 断点续跑：已经归档过的单元不重复做
      if (u.archivePath && fs.existsSync(u.archivePath)) continue;
      // 加密归档**之前**：U 盘插着的话，先把未加密的原始文件备份一份到 U 盘
      await backupPlainToUsb(u.files, u.name);
      // 归档前：非 mp4 / moov 不在前的视频先重封装成 mp4+faststart
      //（失败不阻断归档，保留原文件继续走；这样成品天然能在线播放）
      const norm = await normalizeVideosForArchive(u.files);
      if (norm.converted > 0) {
        u.files = norm.files;
        tasksRepo.update(task.id, { payload: { ...payload, publishUnits: units } });
        taskLog(task.id, 'pipeline').mark('ARCHIVE', `归档前转封装 ${norm.converted} 个视频为 mp4+faststart`, {
          converted: norm.converted,
        });
      }
      const res = await archiveTaskFiles(norm.files, {
        originalName: u.name,
        title: task.title,
        multiFileHint: u.files.length > 1,
        // BT 日志里不出现内容名（用户要求）
        logName: isBt ? HIDDEN_NAME : undefined,
        // argv/子进程输出里会带源文件名 → 隐藏
        hideNames: isBt,
      });
      if (!res.ok) {
        failed = res.error ?? '未知错误';
        break;
      }
      u.archivePath = res.archivePath;
      u.publishedName = res.publishedName;
      u.container = res.container;
      u.originalName = res.originalName;
      u.archiveSize = res.sizeBytes;
      // 逐个落盘，服务重启后能接着做剩下的
      tasksRepo.update(task.id, { payload: { ...payload, publishUnits: units } });
    }
    if (failed) {
      const recoverable = isRecoverableSpaceError(String(failed));
      tasksRepo.update(task.id, {
        status: recoverable ? 'archiving' : 'failed',
        error: recoverable ? `归档空间不足或 U 盘已拔出，等待恢复后自动重试：${failed}` : `归档失败: ${failed}`,
      });
      bus.emitTask(tasksRepo.get(task.id));
      continue;
    }
    const last = units[units.length - 1];
    tasksRepo.update(task.id, {
      status: 'encrypting',
      publishedName: last?.publishedName ?? null,
      payload: {
        ...payload,
        publishUnits: units,
        // 兼容老字段（单单元时就是它）
        archivePath: last?.archivePath,
        originalName: last?.originalName,
        archiveSize: last?.archiveSize,
      },
    });
    taskLog(task.id, 'pipeline').mark('ARCHIVE', `归档完成 ${units.length} 个成品`, {
      // BT 的 originalName 就是内容名/种子文件夹名 → 只记数量与体积
      units: units.map((u) => (isBt
        ? { files: u.files.length, sizeBytes: u.archiveSize }
        : { name: u.originalName, sizeBytes: u.archiveSize })),
    });
    bus.emitTask(tasksRepo.get(task.id));
  }
}

/** 加密：downd_ok_p2 -> 加密临时区 -> 去后缀 -> 消费者目录 */
async function processEncrypting(): Promise<void> {
  const list = tasksRepo.byStatus(['encrypting']) as (Task & { payload?: Record<string, unknown> })[];
  const settings = getSettings();
  const pwd = encryptPassword();
  for (const task of list) {
    const payload = payloadOf(task);
    const units = unitsOf(task);
    const wd = workDirs();
    fs.mkdirSync(wd.encryptTmp, { recursive: true });
    fs.mkdirSync(wd.consumer, { recursive: true });

    let failed: string | null = null;
    const published: { fileId: number; name: string; title: string; sizeBytes: number; path: string }[] = [];

    for (const u of units) {
      if (u.fileId) continue; // 已经发布过的单元（断点续跑）
      const archivePath = String(u.archivePath ?? '');
      const originalName = String(u.originalName ?? u.name ?? task.title ?? `task_${task.id}`);
      if (!archivePath || !fs.existsSync(archivePath)) {
        failed = `归档文件不存在: ${archivePath || '(空)'}`;
        break;
      }
      const base = path.basename(archivePath);
      /**
       * ⚠️ 崩溃安全（用户问"断电了怎么办/能不能恢复"）：
       * 老写法是先把源文件 `move` 进 encryptTmp 再原地加密 —— 一旦中途断电，源文件
       * 已经不在 archiveReady 了，重启后任务发现 `archivePath` 不存在 → 直接判失败，
       * 明文源文件还卡在 encryptTmp 里变成没人管的垃圾、数据也没救回来。
       * 现在：源文件**留在 archiveReady 不动**，加密输出写到临时文件 `.enc.*.part`，
       * 只有加密成功才删源、才把密文搬去 consumer。断电后源还在 → 重启重新加密即可，不丢数据。
       */
      const tmpOut = path.join(wd.encryptTmp, `.enc.${base}.${crypto.randomBytes(3).toString('hex')}.part`);
      const res = await encryptFile(archivePath, tmpOut, pwd);
      if (!res.ok) {
        try {
          fs.rmSync(tmpOut, { force: true });
        } catch {
          /* ignore */
        }
        failed = res.error ?? '未知错误';
        break;
      }
      const encrypted = path.join(wd.encryptTmp, `${base}.data`);
      fs.renameSync(tmpOut, encrypted);            // 临时 → 正式（同分区原子改名）
      const stripped = stripExtension(encrypted);
      let finalPath = moveWithDedup(stripped, wd.consumer, path.basename(stripped));
      fs.rmSync(archivePath, { force: true });     // 密文落位 consumer 之后才删源
      // 加密归档完成后再看一眼 U 盘：在的话把**加密好的成品**剪切到 U 盘（U 盘只是目的地）
      let onUsb = false;
      try {
        const usbConsumer = await usbTargetDirAsync('xiaofeizhe_downd');
        if (usbConsumer && path.resolve(path.dirname(finalPath)) !== path.resolve(usbConsumer)) {
          const dst = path.join(usbConsumer, path.basename(finalPath));
          await copyFileAtomic(finalPath, dst);
          fs.unlinkSync(finalPath);
          finalPath = dst;
          onUsb = true;
          logger.child('pipeline').mark('PUBLISH', `加密归档完成，成品已剪切到 U 盘：${path.basename(dst)}`);
        }
      } catch (e) {
        logger.child('pipeline').warn(`[MARK:PUBLISH] 成品剪切到 U 盘失败（留在本地，稍后自动补搬）：${(e as Error).message}`);
      }
      const sizeBytes = fs.statSync(finalPath).size;
      const fileId = filesRepo.add({
        taskId: task.id,
        name: path.basename(finalPath),
        title: originalName,
        module: task.module,
        sizeBytes,
        path: finalPath,
        container: u.container ?? null,
        onUsb,
      });
      u.fileId = fileId;
      u.publishedName = path.basename(finalPath);
      published.push({ fileId, name: path.basename(finalPath), title: originalName, sizeBytes, path: finalPath });
      tasksRepo.update(task.id, { payload: { ...payload, publishUnits: units } });
      const logName = task.module === 'transmission' ? HIDDEN_NAME : originalName;
      taskLog(task.id, 'pipeline').mark('PUBLISH',
        `发布完成(${published.length}/${units.length}): ${logName}${task.module === 'transmission' ? '' : ` -> ${finalPath}`}`,
        { sizeBytes, fileId });
    }

    if (failed) {
      const recoverable = isRecoverableSpaceError(String(failed));
      tasksRepo.update(task.id, {
        status: recoverable ? 'encrypting' : 'failed',
        error: recoverable ? `加密空间不足或 U 盘已拔出，等待恢复后自动重试：${failed}` : `加密失败: ${failed}`,
        payload: { ...payload, publishUnits: units },
      });
      bus.emitTask(tasksRepo.get(task.id));
      continue;
    }

    const last = published[published.length - 1];
    tasksRepo.update(task.id, {
      status: 'completed',
      progress: 100,
      finishedAt: new Date().toISOString(),
      publishedName: last?.name ?? null,
      payload: {
        ...payloadOf(tasksRepo.get(task.id) as Task & { payload?: Record<string, unknown> }),
        publishUnits: units,
        fileIds: published.map((x) => x.fileId),
        // 兼容老字段（单成品时就是它）
        publishedPath: last?.path,
        fileId: last?.fileId,
      },
    });
    if (published.length > 1) {
      taskLog(task.id, 'pipeline').mark('PUBLISH', `本任务共发布 ${published.length} 个成品`, { fileIds: published.map((x) => x.fileId) });
    }

    // BT：所有成品都发布完了，才清理下载目录 / transmission incomplete 目录
    // （改成"发布之后"是必须的：以前是下载一完成 5 秒后就删，会把还没归档的源文件删掉）
    if (payload.pendingDirCleanup) {
      const torrentName = String(payload.pendingDirCleanupName ?? task.title ?? `task_${task.id}`);
      const freedBytes = cleanupBtTaskDirs(tasksRepo.get(task.id) as Task, torrentName, 'bt-cleanup');
      taskLog(task.id, 'pipeline').mark('BT_CLEANUP', `发布完成后清理任务目录，释放 ${(freedBytes / 1024 / 1024).toFixed(1)}MB`, { freedBytes });
    }
    const updated = tasksRepo.get(task.id);
    bus.emitTask(updated);

    // 每个成品都通知一次前端/安卓（一个任务可能有多个成品）
    for (const p of published) {
      const file = filesRepo.get(p.fileId);
      bus.emitFile({
        action: 'published',
        file: file
          ? {
              id: file.id,
              name: file.name,
              title: file.title,
              module: file.module,
              sizeBytes: file.size_bytes,
              createdAt: file.created_at,
              downloadUrl: `/api/android/download/${file.id}`,
              downloaded: !!file.downloaded,
            }
          : null,
      });
    }
  }
}

export async function pipelineTick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await processArchiving();
    await processEncrypting();
  } catch (e) {
    logger.child('pipeline').error(`[MARK:ERROR] 流水线异常: ${(e as Error).stack ?? (e as Error).message}`);
  } finally {
    running = false;
  }
}

/**
 * 开机清理：删掉上次加密中途断电留下的 `.enc.*.part` 临时文件。
 *
 * 为什么能放心删：这些是"加密输出"的**半成品**，源文件还完好地留在 archiveReady
 * （加密是崩溃安全的，源不会被提前动），重启后任务会重新加密，这些 .part 纯属垃圾。
 * 两个目录都清：SD 卡的 encryptTmp，以及 U 盘插入时 workDirs() 切过去的 encryptTmp。
 */
export function cleanupStaleEncryptParts(): void {
  const dirs = new Set<string>([config.dirs.encryptTmp]);
  try {
    dirs.add(workDirs().encryptTmp);
  } catch {
    /* workDirs 没就绪就算了 */
  }
  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith('.enc.') || !name.endsWith('.part')) continue;
        const p = path.join(dir, name);
        try {
          fs.rmSync(p, { force: true });
          logger.child('pipeline').mark('JUNK_CLEAN', `开机清理加密半成品：${name}`);
        } catch (e) {
          logger.child('pipeline').warn(`清理加密半成品失败 ${p}：${(e as Error).message}`);
        }
      }
    } catch {
      /* ignore */
    }
  }
}

export function startPipeline(): void {
  if (timer) return;
  cleanupStaleEncryptParts(); // 开机先清掉断电残留的加密半成品（源还在 archiveReady，可重来）
  timer = setInterval(() => {
    void pipelineTick();
  }, config.pipelineIntervalMs);
  logger.mark('BOOT', `归档/加密流水线已启动（每 ${Math.round(config.pipelineIntervalMs / 1000)} 秒一轮）`);
}

export function stopPipeline(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/**
 * 为一个"已经下完、就躺在磁盘上"的文件单独创建一个发布任务。
 *
 * 用途：BT 里的大文件（≥「单独发布阈值」）**一下完就提前交付**，不用等整个种子下完
 * —— 用户能更早在手机上取到第一个成品。任务直接以 archiving 状态创建，
 * 跳过下载阶段，交给流水线正常走 归档 → 加密 → 发布。
 * 调用方负责先把该文件在 transmission 里标成 unwanted（否则文件被移走后会被重新校验/重下）。
 */
export function createPublishTask(opts: {
  module: ModuleId;
  title: string;
  platform?: string | null;
  files: string[];
  originalName: string;
  sizeBytes: number;
  parentTaskId: number;
  /** 扫货来源：发布成功后要删哪个目录、删哪个 transmission 任务 */
  harvest?: Record<string, unknown>;
  /**
   * 成品单元（一个单元 = 一个成品）。不传就按"files 全放一个单元"。
   * 一个目录应当只建**一个**任务、带多个单元 —— 否则各单元的处理进度不一致时，
   * 先完成的那个会把目录删掉，正在打包的那个源文件就没了（真踩过）。
   */
  units?: { files: string[]; name: string }[];
}): number {
  const task = tasksRepo.create({
    module: opts.module,
    title: opts.title,
    platform: opts.platform ?? null,
    url: null,
    status: 'archiving',
    priority: 0,
    expectBytes: opts.sizeBytes,
    meta: { files: opts.files.map((f) => path.basename(f)) },
    payload: {
      downloadedPaths: opts.files,
      originalName: opts.originalName,
      publishUnits: opts.units && opts.units.length ? opts.units : [{ files: opts.files, name: opts.originalName }],
      parentTaskId: opts.parentTaskId,
      ...(opts.harvest ? { harvest: opts.harvest } : { earlyHandoff: true }),
    },
  });
  // ⚠️ 这个函数目前只有 BT 扫货会调用：opts.originalName / opts.files 都是内容名与完整路径，
  //    日志里一律不出现（用户要求），只记数量与体积；真实标题照旧写进数据库/界面。
  taskLog(task.id, 'pipeline').mark('BT_EARLY',
    `进入归档：${HIDDEN_NAME}（${(opts.units ?? [{ files: opts.files }]).length} 个成品 / ${opts.files.length} 个文件，${(opts.sizeBytes / 1024 ** 2).toFixed(1)}MB）`,
    { sizeBytes: opts.sizeBytes, parentTaskId: opts.parentTaskId, fileCount: opts.files.length });
  bus.emitTask(tasksRepo.get(task.id));
  return task.id;
}

/** 手工把文件推入归档（模块完成时调用）：更新任务状态即可，流水线会自动接手 */
export function handoffToArchive(
  taskId: number,
  downloadedPaths: string[],
  originalName: string,
  sizeBytes: number,
  opts?: { units?: PublishUnit[]; torrentName?: string; cleanupBtDirs?: boolean },
): void {
  const prev = payloadOf(tasksRepo.get(taskId) as Task & { payload?: Record<string, unknown> });
  const payload: Record<string, unknown> = {
    ...prev,
    downloadedPaths,
    originalName,
  };
  if (opts?.units && opts.units.length) {
    payload.publishUnits = opts.units.map((u) => ({ files: u.files, name: u.name }));
  }
  if (opts?.cleanupBtDirs) {
    payload.pendingDirCleanup = true;
    payload.pendingDirCleanupName = opts.torrentName ?? originalName;
  }
  tasksRepo.update(taskId, {
    // ⚠️ 这里只是"开始归档"，还不能显示 100% —— 以前写 100 会让 BT 页在
    //    种子还没下完时就显示 100%（用户实测踩过）。进度交给后续阶段更新。
    status: 'archiving',
    progress: 0,
    speedBps: 0,
    etaSec: 0,
    totalBytes: sizeBytes,
    downloadedBytes: sizeBytes,
    finishedAt: new Date().toISOString(),
    payload,
  });
  const task = tasksRepo.get(taskId);
  bus.emitTask(task);
  const unitCount = Array.isArray(payload.publishUnits) ? (payload.publishUnits as unknown[]).length : 1;
  // BT：originalName 与 downloadedPaths 都是内容名/完整路径 → 只记数量与体积
  const isBt = task?.module === 'transmission';
  taskLog(taskId, 'pipeline').mark('PIPELINE',
    `下载完成，进入归档队列（${downloadedPaths.length} 个文件 / ${unitCount} 个成品）`,
    isBt
      ? { sizeBytes, fileCount: downloadedPaths.length }
      : { originalName, sizeBytes, files: downloadedPaths });
}
