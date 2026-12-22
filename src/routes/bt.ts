import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { config } from '../core/config';
import { seedsRepo, tasksRepo } from '../core/db';
import { kickScheduler } from '../core/scheduler';
import { logger } from '../core/logger';
import {
  enqueueSeed,
  registerPendingSeeds,
  scanZipUploads,
  setTorrentFilesWanted,
  torrentBriefs,
  torrentDetail,
  torrentStartStop,
  transmissionClient,
} from '../modules/transmission';
import { runBtEvict, reviveTimedOutBt } from '../services/btEvict';
import { transmissionRpc } from '../services/settings';
import { disableBtProxy, enableBtProxy, getBtProxyStatus, originFromRequest, previewBtProxy } from '../services/btProxy';
import { asyncHandler, badRequest, notFound } from '../utils/http';
import { maskFields, maskName, showFileNames } from '../services/mask';
import type { TaskWithPayload } from '../modules/types';

export const btRouter = Router();

fs.mkdirSync(config.dirs.btZip, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.dirs.btZip),
    filename: (_req, file, cb) => {
      const safe = file.originalname.replace(/[\\/]/g, '_');
      cb(null, `${Date.now()}_${safe}`);
    },
  }),
  limits: { fileSize: 512 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!/\.zip$/i.test(file.originalname)) {
      cb(new Error('只支持上传 .zip 种子压缩包'));
      return;
    }
    cb(null, true);
  },
});

btRouter.post(
  '/upload',
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw badRequest('未收到上传文件（字段名应为 file）');
    // 上传的 zip 名往往就是资源名 → 日志脱敏（用户要求 BT 日志不出现名字）
    logger.info(`收到种子 zip 上传（名称已隐藏，${req.file.size} 字节）`);
    const extracted = await scanZipUploads();
    registerPendingSeeds();
    const seeds = seedsRepo.all();
    res.json({ zipName: req.file.filename, extracted, seeds });
  }),
);

btRouter.get(
  '/seeds',
  asyncHandler(async (_req, res) => {
    registerPendingSeeds();
    const seeds = seedsRepo.all();
    // 实时带上 transmission(9091) 的状态：Paused / Error: No data found / Downloading / Seeding…
    const torrentIds: number[] = [];
    const torrentOfSeed = new Map<number, number>();
    for (const seed of seeds) {
      if (!seed.taskId) continue;
      const task = tasksRepo.get(seed.taskId) as { payload?: Record<string, unknown> } | null;
      const tid = Number((task?.payload ?? {}).torrentId ?? 0);
      if (tid) {
        torrentIds.push(tid);
        torrentOfSeed.set(seed.id, tid);
      }
    }
    const briefs = await torrentBriefs(torrentIds);
    const items = seeds.map((seed) => {
      const tid = torrentOfSeed.get(seed.id) ?? 0;
      return { ...seed, bt: tid ? briefs.get(tid) ?? null : null };
    });
    // 隐私开关：隐藏时种子名统一显示 ****（bt 里不含名字）
    res.json({ items: maskFields(items as unknown as Record<string, unknown>[], ['name']) });
  }),
);

/** 种子详情：transmission 里每个文件的大小/已下/是否勾选（相当于 9091 的点进去看详情） */
btRouter.get(
  '/seeds/:id',
  asyncHandler(async (req, res) => {
    const seed = seedsRepo.get(Number(req.params.id));
    if (!seed) throw notFound('种子不存在');
    const task = seed.taskId ? (tasksRepo.get(seed.taskId) as TaskWithPayload | null) : null;
    const torrentId = Number(((task?.payload ?? {}) as Record<string, unknown>).torrentId ?? 0);
    const torrent = torrentId ? await torrentDetail(torrentId) : null;
    const mask = !showFileNames();
    res.json({
      title: mask ? maskName(seed.name) : seed.name,
      seed: { ...seed, name: mask ? maskName(seed.name) : seed.name },
      task: task
        ? {
            id: task.id,
            status: task.status,
            error: task.error,
            progress: task.progress,
            speedBps: task.speedBps,
          }
        : null,
      torrent: torrent
        ? {
            ...torrent,
            files: torrent.files.map((f) => ({ ...f, name: mask ? maskName(f.name) : f.name })),
          }
        : null,
    });
  }),
);

/** 勾选要下载的文件（transmission: files-wanted / files-unwanted） */
btRouter.post(
  '/seeds/:id/files',
  asyncHandler(async (req, res) => {
    const seed = seedsRepo.get(Number(req.params.id));
    if (!seed) throw notFound('种子不存在');
    const task = seed.taskId ? (tasksRepo.get(seed.taskId) as TaskWithPayload | null) : null;
    const torrentId = Number(((task?.payload ?? {}) as Record<string, unknown>).torrentId ?? 0);
    if (!torrentId) throw badRequest('该种子还没有进入 transmission（尚未开始下载）');
    const wanted = Array.isArray(req.body?.wanted) ? (req.body.wanted as unknown[]).map((n) => Number(n)) : [];
    if (!wanted.length) throw badRequest('至少要保留一个文件');
    await setTorrentFilesWanted(torrentId, wanted);
    const detail = await torrentDetail(torrentId);
    if (detail) {
      const kept = detail.files.filter((f) => wanted.includes(f.index));
      const selectedBytes = kept.reduce((sum, f) => sum + f.length, 0);
      const payload = (tasksRepo.get(task!.id as number) as { payload?: Record<string, unknown> } | null)?.payload ?? {};
      tasksRepo.update(Number(task!.id), {
        expectBytes: selectedBytes,
        payload: { ...payload, selectedBytes },
      });
      seedsRepo.update(seed.id, { sizeBytes: selectedBytes, fileCount: kept.length });
    }
    res.json({ ok: true, detail });
  }),
);

/** 开始 / 暂停这个种子的下载（相当于 9091 上的 Start / Pause） */
btRouter.post(
  '/seeds/:id/action',
  asyncHandler(async (req, res) => {
    const seed = seedsRepo.get(Number(req.params.id));
    if (!seed) throw notFound('种子不存在');
    const action = String(req.body?.action ?? '');
    if (action !== 'start' && action !== 'stop') throw badRequest('未知操作（只支持 start / stop）');
    const task = seed.taskId ? (tasksRepo.get(seed.taskId) as TaskWithPayload | null) : null;
    const torrentId = Number(((task?.payload ?? {}) as Record<string, unknown>).torrentId ?? 0);
    if (!torrentId) throw badRequest('该种子还没有进入 transmission（尚未开始下载）');
    await torrentStartStop(torrentId, action);
    if (task && ['waiting', 'parsing', 'downloading', 'paused', 'failed'].includes(task.status)) {
      const payload = (task.payload ?? {}) as Record<string, unknown>;
      if (action === 'start') {
        tasksRepo.update(task.id, { status: 'downloading', error: null, payload: { ...payload, pausedBySpace: false } });
      } else {
        tasksRepo.update(task.id, { status: 'paused', speedBps: 0, error: null });
      }
      kickScheduler();
    }
    res.json({ ok: true, torrent: await torrentDetail(torrentId) });
  }),
);

btRouter.post(
  '/seeds/actions',
  asyncHandler(async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((n: unknown) => Number(n)).filter((n: number) => Number.isFinite(n)) : [];
    const action = String(req.body?.action ?? '');
    if (ids.length === 0) throw badRequest('请选择种子');
    const results: { id: number; ok: boolean; message?: string; taskId?: number }[] = [];
    for (const id of ids) {
      const seed = seedsRepo.get(id);
      if (!seed) {
        results.push({ id, ok: false, message: '种子不存在' });
        continue;
      }
      if (action === 'enqueue') {
        const task = enqueueSeed(seed);
        results.push({ id, ok: true, taskId: task.id });
      } else if (action === 'delete') {
        // 删除种子记录 + 文件（若仍在待下载目录）
        if (seed.path.startsWith(config.dirs.btPending)) {
          fs.rmSync(seed.path, { force: true });
        }
        seedsRepo.delete(id);
        results.push({ id, ok: true });
      } else if (action === 'refresh') {
        registerPendingSeeds();
        results.push({ id, ok: true });
      } else {
        throw badRequest(`未知操作: ${action}`);
      }
    }
    kickScheduler();
    res.json({ ok: true, results, items: seedsRepo.all() });
  }),
);

btRouter.get(
  '/status',
  asyncHandler(async (_req, res) => {
    let version: string | null = null;
    try {
      const s = await transmissionClient().call<{ version?: string }>('session-get', {}, 4000);
      version = s?.version ?? 'unknown';
    } catch {
      version = null;
    }
    res.json({
      running: version !== null,
      rpc: { host: transmissionRpc().host, port: transmissionRpc().port },
      version,
      pendingSeeds: seedsRepo.all().filter((s) => s.status === 'pending').length,
      dirs: { zip: config.dirs.btZip, pending: config.dirs.btPending, queued: config.dirs.btQueued },
    });
  }),
);

btRouter.delete(
  '/seeds/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const seed = seedsRepo.get(id);
    if (!seed) throw notFound('种子不存在');
    if (seed.path.startsWith(config.dirs.btPending)) fs.rmSync(seed.path, { force: true });
    seedsRepo.delete(id);
    res.json({ ok: true });
  }),
);

/** BT 出清：预览将要被清理/挽救的任务（dry-run，不修改任何数据） */
btRouter.get(
  '/stale',
  asyncHandler(async (_req, res) => {
    const summary = await runBtEvict({ dryRun: true });
    res.json(summary);
  }),
);

/** BT 出清：立即执行一次（手动触发） */
btRouter.post(
  '/evict',
  asyncHandler(async (_req, res) => {
    const summary = await runBtEvict({ dryRun: false });
    kickScheduler();
    res.json(summary);
  }),
);

/** 拉活：把因「下载时间过长被超时清理」而失败的任务重新丢回下载队列 */
btRouter.post(
  '/revive-timed-out',
  asyncHandler(async (_req, res) => {
    const r = reviveTimedOutBt();
    kickScheduler();
    res.json({ ok: true, revived: r.revived, items: r.items });
  }),
);

/** 该模块任务列表（便于前端单独展示） */
btRouter.get('/tasks', (_req, res) => {
  const { items, total } = tasksRepo.list({ modules: ['transmission'], pageSize: 100 });
  res.json({ items: maskFields(items as unknown as Record<string, unknown>[], ['title']), total });
});

// ---------------------------------------------------------------------------
//  transmission 反向代理开关（把 127.0.0.1:9091 通过 nginx 子路径暴露到外网）
//  远程服务器通常只开 22/80/443，不开这个开关，外面的浏览器永远打不开 9091。
// ---------------------------------------------------------------------------

/** 查看开关状态（nginx 当前是否有我们的 location + transmission 会话信息） */
btRouter.get(
  '/proxy',
  asyncHandler(async (req, res) => {
    const origin = originFromRequest(req);
    res.json(await getBtProxyStatus({ origin: origin.base, originSource: origin.source, originHint: origin.hint }));
  }),
);

/** 开关：{ enabled: true|false, force?: boolean, subPath?, target? } */
btRouter.post(
  '/proxy',
  asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as { enabled?: unknown; force?: unknown; subPath?: unknown; target?: unknown };
    const subPath = typeof body.subPath === 'string' && body.subPath.trim() ? body.subPath.trim() : undefined;
    const target = typeof body.target === 'string' && body.target.trim() ? body.target.trim() : undefined;
    if (typeof body.enabled !== 'boolean') throw badRequest('请求体需要 { enabled: true|false }');
    const origin = originFromRequest(req);
    const common = { subPath, target, origin: origin.base, originSource: origin.source, originHint: origin.hint };
    const status = body.enabled
      ? await enableBtProxy({ ...common, force: body.force === true })
      : await disableBtProxy(common);
    // 开关响应里必须直接带上访问地址：否则页面要等下一轮轮询（15s）才显示出来
    res.json({ ...status, url: status.url ?? null });
  }),
);

/** 预览将要写入的 nginx 配置（不改任何文件，方便用户/我核对） */
btRouter.get(
  '/proxy/preview',
  asyncHandler(async (req, res) => {
    const subPath = typeof req.query.subPath === 'string' ? req.query.subPath : undefined;
    const target = typeof req.query.target === 'string' ? req.query.target : undefined;
    res.json(previewBtProxy({ subPath, target }));
  }),
);
