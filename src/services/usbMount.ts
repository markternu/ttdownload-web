/**
 * 树莓派外部存储（U 盘 / 移动硬盘）检测、自动挂载、归档资源剪切、弹出。
 *
 * 约束（用户明确）：
 *  - 同一时刻只有一个外部存储设备（要么 U 盘、要么移动硬盘）
 *  - 用户不知道何时插入 → 后台每 10 秒巡检一次，插了没挂载就自动挂载
 *  - 归档好的资源（consumer 目录里的成品）直接"剪切"到 U 盘根目录的 ttdownload/ 下
 *  - 页面显示已挂载的盘 + 「弹出」按钮（sync + umount）
 *
 * 服务以 root 运行（deploy.sh 里 User=root），所以 mount/umount 直接执行，无需 sudo。
 */
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../core/config';
import { logger } from '../core/logger';
import { getSettings } from './settings';
import { filesRepo } from '../core/db';

const MOUNT_DIR = '/mnt/usb';
const execFileP = promisify(execFile);
/** 本次进程启动的随机标识：只有同一进程里的失败重试才允许续传 .part（断电重启后不续） */
export const USB_COPY_BOOT = Math.random().toString(36).slice(2, 10);
const TARGET_DIR = 'ttdownload';

/** 归档/加密/成品三个"文件操作"目录：U 盘在时切到 U 盘，否则用 SD 默认目录 */
export interface WorkDirs {
  archiveReady: string;
  encryptTmp: string;
  consumer: string;
  onUsb: boolean;
}

export function workDirs(): WorkDirs {
  // ⚠️ 用户明确要求：**U 盘只用来"下载完拷贝过去"**。
  //    下载 / 归档 / 加密 / 发布的工作目录永远在 SD 卡上 —— 不再因为插着 U 盘就切过去。
  //    （血案：U 盘被拔/推不出时，整个流水线直接炸；而且会在 U 盘上做下载存储。）
  return {
    archiveReady: config.dirs.archiveReady,
    encryptTmp: config.dirs.encryptTmp,
    consumer: config.dirs.consumer,
    onUsb: false,
  };
}

/** 当前 U 盘的挂载点——必须"已挂载 + 真的是个挂载点"才返回（拔盘后 /mnt/usb 只是 SD 上的空目录） */
export function usbMountPoint(): string | null {
  const s = getCachedUsbState();
  if (!s.mounted || !s.mountpoint) return null;
  try {
    if (!fs.statSync(s.mountpoint).isDirectory()) return null;
  } catch {
    return null;
  }
  // 确认它真的是挂载点，避免把文件写到 root fs 上的 /mnt/usb（SD 卡）里去
  if (!listMounts().some((m) => m.target === s.mountpoint)) return null;
  return s.mountpoint;
}

/** U 盘上的 tt​download/<sub> 目录（没插 U 盘 → null）。只用于"拷贝成品过去"，绝不用于下载/归档。 */
export function usbTargetDir(sub: string): string | null {
  const mp = usbMountPoint();
  return mp ? path.join(mp, TARGET_DIR, sub) : null;
}

/** 有效预留空间：U 盘挂载时那 10G 红线取消（文件操作周转用 U 盘的空间），否则照旧 10G */
export function effectiveReserve(): number {
  // U 盘不再承载下载/归档 → 空间红线按 SD 卡的预留来，不因插着 U 盘就取消
  return getSettings().reserveFreeBytes;
}

export interface UsbState {
  /** 是否插着外部盘（U 盘/移动硬盘） */
  present: boolean;
  /** 是否已挂载 */
  mounted: boolean;
  device?: string;
  mountpoint?: string;
  fstype?: string;
  label?: string;
  sizeBytes?: number;
  freeBytes?: number;
  /** 检测到重复挂载/失效挂载，需要"全部卸载后重新挂载" */
  needsReset?: boolean;
  /** 该分区当前的全部挂载点（诊断用） */
  mounts?: string[];
  lastError?: string;
}

interface Block {
  name: string;
  type: string;
  size: string;
  fstype: string | null;
  mountpoint: string | null;
  model: string | null;
  tran: string | null;
}

function lsblk(): Block[] {
  try {
    const out = execFileSync('lsblk', ['-J', '-o', 'NAME,TYPE,SIZE,FSTYPE,MOUNTPOINT,MODEL,TRAN'], { encoding: 'utf8', timeout: 5000 });
    const j = JSON.parse(out) as { blockdevices?: unknown[] };
    const blocks: Block[] = [];
    const walk = (nodes: unknown[]) => {
      for (const n of nodes as Array<Record<string, unknown>>) {
        blocks.push({
          name: String(n.name ?? ''),
          type: String(n.type ?? ''),
          size: String(n.size ?? ''),
          fstype: n.fstype ? String(n.fstype) : null,
          mountpoint: n.mountpoint ? String(n.mountpoint) : null,
          model: n.model ? String(n.model) : null,
          tran: n.tran ? String(n.tran) : null,
        });
        if (Array.isArray(n.children)) walk(n.children);
      }
    };
    walk(j.blockdevices ?? []);
    return blocks;
  } catch {
    return [];
  }
}

// 根盘是哪块开机就不会变，缓存起来，别每 10 秒重复跑 findmnt
let _rootDevice: string | null = null;
function rootDevice(): string {
  if (_rootDevice === null) {
    try {
      _rootDevice = execFileSync('findmnt', ['-n', '-o', 'SOURCE', '/'], { encoding: 'utf8', timeout: 3000 }).trim();
    } catch {
      _rootDevice = '';
    }
  }
  return _rootDevice;
}

function parseSize(s: string): number {
  const m = /^([\d.]+)\s*([KMGTPE]?)/i.exec(s.trim());
  if (!m) return 0;
  const n = Number.parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  const mult = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4, P: 1024 ** 5, E: 1024 ** 6 } as Record<string, number>;
  return Math.round(n * (mult[unit] ?? 1));
}

function freeOf(mountpoint: string): number {
  try {
    const out = execFileSync('df', ['-B1', '--output=avail', mountpoint], { encoding: 'utf8', timeout: 5000 });
    const lines = out.trim().split('\n');
    return Number.parseInt(lines[lines.length - 1]?.trim() ?? '0', 10) || 0;
  } catch {
    return 0;
  }
}

/** 判断某块磁盘是不是"外部盘"（排除系统盘 mmcblk0 / vda / 以及根盘） */
function isExternalDiskWith(b: Block, root: string): boolean {
  if (b.type !== 'disk') return false;
  const rootDisk = root.replace(/[0-9]+$/, ''); // /dev/vda1 -> /dev/vda
  const dev = `/dev/${b.name}`;
  if (dev === rootDisk) return false;
  // 明确标记为 usb 的，或 sd[a-z] 且不是根盘（USB/SATA 移动盘）
  if (b.tran === 'usb') return true;
  if (/^sd[a-z]$/.test(b.name) && b.name !== rootDisk.replace(/^\/dev\//, '')) return true;
  return false;
}

function isExternalDisk(b: Block): boolean {
  return isExternalDiskWith(b, rootDevice());
}

/** 系统里所有挂载点（target / source / fstype） */
function listMounts(): { target: string; source: string; fstype: string | null }[] {
  try {
    const out = execFileSync('findmnt', ['-rn', '-o', 'TARGET,SOURCE,FSTYPE'], { encoding: 'utf8', timeout: 5000 });
    const rows: { target: string; source: string; fstype: string | null }[] = [];
    for (const line of out.trim().split('\n')) {
      if (!line.trim()) continue;
      const [target, source, fstype] = line.split(/\s+/);
      if (target && source) rows.push({ target, source, fstype: fstype || null });
    }
    return rows;
  } catch {
    return [];
  }
}

/** 挂载点是不是**真的活着**（能 stat 且能写）。断电/拔盘留下的挂载点 stat 会失败。 */
function isLiveMount(target: string): boolean {
  try {
    fs.statSync(target);
    fs.accessSync(target, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** 同一个分区可能有多个挂载点：只挑一个"活的"用（优先固定点 /mnt/usb）；清理交给 resetUsbMount */
function pickMountTarget(mounts: { target: string; source: string }[], prefer = MOUNT_DIR): { target: string | null; duplicates: boolean; stale: boolean } {
  if (!mounts.length) return { target: null, duplicates: false, stale: false };
  const live = mounts.filter((m) => isLiveMount(m.target));
  const stale = mounts.length - live.length;
  if (!live.length) return { target: null, duplicates: false, stale: stale > 0 };
  const preferred = live.find((m) => m.target === prefer) ?? live[0];
  return { target: preferred.target, duplicates: live.length > 1, stale: stale > 0 };
}

export function getUsbState(): UsbState {
  const blocks = lsblk();
  const disks = blocks.filter(isExternalDisk);
  const diskNames = new Set(disks.map((d) => d.name));
  const parts = blocks.filter((b) => b.type === 'part' && [...diskNames].some((d) => b.name.startsWith(d)));
  const present = disks.length > 0;

  // ⚠️ 同一个分区可能被挂到多个地方（udisks 的 /media/mypi/upo、我们的 /mnt/usb，
  //    拔插后还可能出现 upo1）—— 以 findmnt 的实际挂载为准，挑一个活的、把多余的/失效的清掉。
  const mounts = listMounts();
  for (const p of parts) {
    const src = `/dev/${p.name}`;
    const mine = mounts.filter((m) => m.source === src || m.source.endsWith(`/${p.name}`));
    if (!mine.length) continue;
    const all = mine.map((m) => m.target);
    const pick = pickMountTarget(mine);
    if (!pick.target) {
      // 全是失效挂载（拔盘残留）→ 让巡检"全部推出后重新挂载"
      return {
        present: true,
        mounted: false,
        device: src,
        fstype: p.fstype ?? undefined,
        label: p.model ?? undefined,
        sizeBytes: parseSize(p.size),
        needsReset: true,
        mounts: all,
        lastError: 'U 盘挂载点已失效（可能拔松了），正在全部卸载后重新挂载…',
      };
    }
    return {
      present: true,
      mounted: true,
      device: src,
      mountpoint: pick.target,
      fstype: p.fstype ?? undefined,
      label: p.model ?? p.fstype ?? undefined,
      sizeBytes: parseSize(p.size),
      freeBytes: freeOf(pick.target),
      // 统一到固定挂载点 /mnt/usb：udisks 挂到 /media/mypi/upo 那种路径权限不可控
      needsReset: pick.duplicates || pick.stale || pick.target !== MOUNT_DIR,
      mounts: all,
    };
  }

  const mountable = parts.find((p) => p.fstype && !p.mountpoint);
  return {
    present,
    mounted: false,
    device: mountable ? `/dev/${mountable.name}` : undefined,
    fstype: mountable?.fstype ?? undefined,
    label: mountable?.model ?? undefined,
    sizeBytes: mountable ? parseSize(mountable.size) : undefined,
    lastError: present && !mountable ? '检测到外部盘，但没找到带文件系统的分区（可能是未分区/未格式化的盘）' : undefined,
  };
}

export function autoMount(): UsbState {
  const s = getUsbState();
  if (s.mounted) return s;
  if (!s.device || !s.fstype) return s;
  try {
    fs.mkdirSync(MOUNT_DIR, { recursive: true });
    execFileSync('mount', [s.device, MOUNT_DIR], { timeout: 15000 });
    logger.child('usb').mark('USB', `已自动挂载外部盘 ${s.device} → ${MOUNT_DIR}`);
    return getUsbState();
  } catch (e) {
    const msg = (e as Error).message;
    return { ...s, lastError: `自动挂载失败：${msg}` };
  }
}

/**
 * 把 U 盘的**所有挂载点**（upo、upo1、/mnt/usb…）全部卸载，再干净地重新挂到固定点 /mnt/usb。
 * 用户要求：出现 upo/upo1 同时存在时，先都"推出"，再重新挂载。
 */
export function resetUsbMount(): UsbState {
  const blocks = lsblk();
  const disks = blocks.filter(isExternalDisk);
  const names = new Set(disks.map((d) => d.name));
  const parts = blocks.filter((b) => b.type === 'part' && [...names].some((n) => b.name.startsWith(n)));
  const mounts = listMounts();
  const targets = new Set<string>();
  for (const p of parts) {
    const src = `/dev/${p.name}`;
    for (const m of mounts) if (m.source === src || m.source.endsWith(`/${p.name}`)) targets.add(m.target);
  }
  if (targets.size > 0) {
    for (const t of targets) {
      try {
        execFileSync('umount', ['-l', t], { timeout: 10000 });
      } catch {
        /* 忙/已卸载都继续 */
      }
    }
    logger.child('usb').mark('USB', `已把 U 盘的全部挂载点推出：${[...targets].join('、')}（准备重新挂载）`);
  }
  const part = parts.find((p) => p.fstype);
  if (!part) return getUsbState();
  try {
    fs.mkdirSync(MOUNT_DIR, { recursive: true });
    execFileSync('mount', [`/dev/${part.name}`, MOUNT_DIR], { timeout: 20000 });
    logger.child('usb').mark('USB', `已重新挂载 /dev/${part.name} → ${MOUNT_DIR}`);
  } catch (e) {
    logger.child('usb').warn(`重新挂载失败：${(e as Error).message}`);
  }
  return getUsbState();
}

/* ------------------------------------------------------------------ */
/*  异步版读取/挂载（巡检、路由用）：U 盘卡死也不会阻塞 Node 事件循环      */
/* ------------------------------------------------------------------ */

async function runQuiet(cmd: string, args: string[], timeoutMs: number): Promise<string | null> {
  try {
    const { stdout } = await execFileP(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
    return String(stdout);
  } catch {
    return null;
  }
}

async function rootDeviceAsync(): Promise<string> {
  if (_rootDevice === null) {
    _rootDevice = ((await runQuiet('findmnt', ['-n', '-o', 'SOURCE', '/'], 3000)) ?? '').trim();
  }
  return _rootDevice;
}

async function lsblkAsync(): Promise<Block[]> {
  const out = await runQuiet('lsblk', ['-J', '-o', 'NAME,TYPE,SIZE,FSTYPE,MOUNTPOINT,MODEL,TRAN'], 5000);
  if (!out) return [];
  try {
    const j = JSON.parse(out) as { blockdevices?: unknown[] };
    const blocks: Block[] = [];
    const walk = (nodes: unknown[]) => {
      for (const n of nodes as Array<Record<string, unknown>>) {
        blocks.push({
          name: String(n.name ?? ''),
          type: String(n.type ?? ''),
          size: String(n.size ?? ''),
          fstype: n.fstype ? String(n.fstype) : null,
          mountpoint: n.mountpoint ? String(n.mountpoint) : null,
          model: n.model ? String(n.model) : null,
          tran: n.tran ? String(n.tran) : null,
        });
        if (Array.isArray(n.children)) walk(n.children);
      }
    };
    walk(j.blockdevices ?? []);
    return blocks;
  } catch {
    return [];
  }
}

async function freeOfAsync(mountpoint: string): Promise<number> {
  const out = await runQuiet('df', ['-B1', '--output=avail', mountpoint], 5000);
  if (!out) return 0;
  const lines = out.trim().split('\n');
  return Number.parseInt(lines[lines.length - 1]?.trim() ?? '0', 10) || 0;
}

async function listMountsAsync(): Promise<{ target: string; source: string; fstype: string | null }[]> {
  const out = await runQuiet('findmnt', ['-rn', '-o', 'TARGET,SOURCE,FSTYPE'], 5000);
  if (!out) return [];
  const rows: { target: string; source: string; fstype: string | null }[] = [];
  for (const line of out.trim().split('\n')) {
    if (!line.trim()) continue;
    const [target, source, fstype] = line.split(/\s+/);
    if (target && source) rows.push({ target, source, fstype: fstype || null });
  }
  return rows;
}

async function isLiveMountAsync(target: string): Promise<boolean> {
  try {
    await fs.promises.stat(target);
    await fs.promises.access(target, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function pickMountTargetAsync(mounts: { target: string; source: string }[], prefer = MOUNT_DIR) {
  if (!mounts.length) return { target: null as string | null, duplicates: false, stale: false };
  const flags = await Promise.all(mounts.map((m) => isLiveMountAsync(m.target)));
  const live = mounts.filter((_, i) => flags[i]);
  const stale = mounts.length - live.length;
  if (!live.length) return { target: null as string | null, duplicates: false, stale: stale > 0 };
  const preferred = live.find((m) => m.target === prefer) ?? live[0];
  return { target: preferred.target as string | null, duplicates: live.length > 1, stale: stale > 0 };
}

export async function getUsbStateAsync(): Promise<UsbState> {
  const blocks = await lsblkAsync();
  const root = await rootDeviceAsync();
  const disks = blocks.filter((d) => isExternalDiskWith(d, root));
  const diskNames = new Set(disks.map((d) => d.name));
  const parts = blocks.filter((b) => b.type === 'part' && [...diskNames].some((d) => b.name.startsWith(d)));
  const present = disks.length > 0;
  const mounts = await listMountsAsync();
  for (const p of parts) {
    const src = `/dev/${p.name}`;
    const mine = mounts.filter((m) => m.source === src || m.source.endsWith(`/${p.name}`));
    if (!mine.length) continue;
    const all = mine.map((m) => m.target);
    const pick = await pickMountTargetAsync(mine);
    if (!pick.target) {
      return {
        present: true,
        mounted: false,
        device: src,
        fstype: p.fstype ?? undefined,
        label: p.model ?? undefined,
        sizeBytes: parseSize(p.size),
        needsReset: true,
        mounts: all,
        lastError: 'U 盘挂载点已失效（可能拔松了），正在全部卸载后重新挂载…',
      };
    }
    return {
      present: true,
      mounted: true,
      device: src,
      mountpoint: pick.target,
      fstype: p.fstype ?? undefined,
      label: p.model ?? p.fstype ?? undefined,
      sizeBytes: parseSize(p.size),
      freeBytes: await freeOfAsync(pick.target),
      needsReset: pick.duplicates || pick.stale || pick.target !== MOUNT_DIR,
      mounts: all,
    };
  }
  const mountable = parts.find((p) => p.fstype && !p.mountpoint);
  return {
    present,
    mounted: false,
    device: mountable ? `/dev/${mountable.name}` : undefined,
    fstype: mountable?.fstype ?? undefined,
    label: mountable?.model ?? undefined,
    sizeBytes: mountable ? parseSize(mountable.size) : undefined,
    lastError: present && !mountable ? '检测到外部盘，但没找到带文件系统的分区（可能是未分区/未格式化的盘）' : undefined,
  };
}

export async function autoMountAsync(): Promise<UsbState> {
  const s = await getUsbStateAsync();
  if (s.mounted) return s;
  if (!s.device || !s.fstype) return s;
  try {
    await fs.promises.mkdir(MOUNT_DIR, { recursive: true });
    await execFileP('mount', [s.device, MOUNT_DIR], { timeout: 20000 });
    logger.child('usb').mark('USB', `已自动挂载外部盘 ${s.device} → ${MOUNT_DIR}`);
    return getUsbStateAsync();
  } catch (e) {
    return { ...s, lastError: `自动挂载失败：${(e as Error).message}` };
  }
}

export async function resetUsbMountAsync(): Promise<UsbState> {
  const blocks = await lsblkAsync();
  const root = await rootDeviceAsync();
  const disks = blocks.filter((d) => isExternalDiskWith(d, root));
  const names = new Set(disks.map((d) => d.name));
  const parts = blocks.filter((b) => b.type === 'part' && [...names].some((n) => b.name.startsWith(n)));
  const mounts = await listMountsAsync();
  const targets = new Set<string>();
  for (const p of parts) {
    const src = `/dev/${p.name}`;
    for (const m of mounts) if (m.source === src || m.source.endsWith(`/${p.name}`)) targets.add(m.target);
  }
  if (targets.size > 0) {
    for (const t of targets) {
      await runQuiet('umount', ['-l', t], 10000);
    }
    logger.child('usb').mark('USB', `已把 U 盘的全部挂载点推出：${[...targets].join('、')}（准备重新挂载）`);
  }
  const part = parts.find((p) => p.fstype);
  if (!part) return getUsbStateAsync();
  try {
    await fs.promises.mkdir(MOUNT_DIR, { recursive: true });
    await execFileP('mount', [`/dev/${part.name}`, MOUNT_DIR], { timeout: 25000 });
    logger.child('usb').mark('USB', `已重新挂载 /dev/${part.name} → ${MOUNT_DIR}`);
  } catch (e) {
    logger.child('usb').warn(`重新挂载失败：${(e as Error).message}`);
  }
  return getUsbStateAsync();
}

/** 异步版：确认 U 盘挂载点是真的挂载点（不是 SD 上的 /mnt/usb 空目录） */
export async function usbMountPointAsync(): Promise<string | null> {
  const s = getCachedUsbState();
  if (!s.mounted || !s.mountpoint) return null;
  try {
    const st = await fs.promises.stat(s.mountpoint);
    if (!st.isDirectory()) return null;
  } catch {
    return null;
  }
  if (!(await listMountsAsync()).some((m) => m.target === s.mountpoint)) return null;
  return s.mountpoint;
}

export async function usbTargetDirAsync(sub: string): Promise<string | null> {
  const mp = await usbMountPointAsync();
  return mp ? path.join(mp, TARGET_DIR, sub) : null;
}

let lastEjectedDevice: string | null = null;

/** 异步弹出（sync + umount 用异步子进程，避免把 Node 事件循环卡住） */
export async function ejectUsbAsync(): Promise<UsbState> {
  const s = await getUsbStateAsync();
  if (!s.mounted) return s;
  if (copyRunning) {
    // 正在拷贝时不要推：强行推/拔会把文件写坏，也会让 U 盘卡死
    return { ...s, lastError: '正在拷贝文件到 U 盘，请等文件页显示「已在 U 盘」后再点推出（强行拔盘可能损坏文件）' };
  }
  const mp = s.mountpoint ?? MOUNT_DIR;
  try {
    // ⚠️ 只刷 **U 盘这个文件系统**（sync -f <挂载点>）。
    //    以前用全局 sync：会把 SD 卡的脏数据也一起刷 —— SD 上有几十 GB 下载/日志时，
    //    sync 能卡几分钟，整机 I/O 被拖死（SSH 登录都 reset），这就是 2026-12-21 事故的放大器。
    //    umount 本身也会把该文件系统刷干净，所以 sync -f 失败也不影响。
    await execFileP('sync', ['-f', mp], { timeout: 30000 }).catch(() => undefined);
    await execFileP('umount', [mp], { timeout: 60000 });
    lastEjectedDevice = s.device ?? null;
    logger.child('usb').mark('USB', `已弹出外部盘 ${s.device}（${mp}）`);
  } catch (e) {
    return { ...s, lastError: `弹出失败（可能有进程还在占用，比如还在拷贝文件）：${(e as Error).message}` };
  }
  return getUsbStateAsync();
}

export function ejectUsb(): UsbState {
  const s = getUsbState();
  if (!s.mounted) return s;
  const mp = s.mountpoint ?? MOUNT_DIR;
  try {
    execFileSync('sync', ['-f', mp], { timeout: 30000 }); // 只刷 U 盘，别全局 sync
    // ⚠️ 用**实际挂载点**卸载：U 盘可能被系统 udisks2 自动挂到 /media/xxx，而不是 /mnt/usb
    execFileSync('umount', [mp], { timeout: 30000 });
    lastEjectedDevice = s.device ?? null; // 记住刚弹出的盘：后台巡检别再把它自动挂回去
    logger.child('usb').mark('USB', `已弹出外部盘 ${s.device}（${mp}）`);
  } catch (e) {
    return { ...s, lastError: `弹出失败（可能有进程还在占用）：${(e as Error).message}` };
  }
  return getUsbState();
}


/**
 * 限速用的 Transform：每块数据按"传输耗时"延迟一下，
 * 把整体速度压到 rateBytesPerSec（0=不限速），别把 SD/USB 总线打满。
 */
class ThrottleStream extends Transform {
  constructor(private readonly rateBytesPerSec: number) {
    super();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    if (this.rateBytesPerSec <= 0) {
      this.push(chunk);
      cb();
      return;
    }
    const delayMs = Math.max(0, (chunk.length / this.rateBytesPerSec) * 1000);
    setTimeout(() => {
      this.push(chunk);
      cb();
    }, delayMs);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 是否有一轮成品拷贝正在跑（推出时要检查：拷贝中不要推） */
let copyRunning = false;


/** 续传前校验：.part 末尾 64KB 必须和源文件同偏移内容一致，否则丢弃重拷（防半截脏数据） */
async function partTailMatches(from: string, tmp: string, start: number): Promise<boolean> {
  if (start <= 0) return true;
  let fa: fs.promises.FileHandle | null = null;
  let fb: fs.promises.FileHandle | null = null;
  try {
    const CHUNK = 64 * 1024;
    const offset = Math.max(0, start - CHUNK);
    const len = start - offset;
    if (len <= 0) return true;
    const a = Buffer.alloc(len);
    const b = Buffer.alloc(len);
    fa = await fs.promises.open(from, 'r');
    fb = await fs.promises.open(tmp, 'r');
    await fa.read(a, 0, len, offset);
    await fb.read(b, 0, len, offset);
    return a.equals(b);
  } catch {
    return false;
  } finally {
    if (fa) await fa.close().catch(() => undefined);
    if (fb) await fb.close().catch(() => undefined);
  }
}

/**
 * 原子拷贝（**异步、全速**、支持**断点续传**）：
 *   `.part` → fsync → rename。
 * 失败时**保留** `.part` 和 `.part.meta`（记录源文件 size/mtime），下次从断点继续，
 * 不再每次都从 0 重拷（用户实测 1.4G 文件到 80% 失败后要能接着拷）。
 * `.part.meta` 里记着源文件指纹：源变了就丢掉旧 `.part` 从头来，避免拼错内容。
 * 带**卡死看门狗**：长时间没有进度才中止（默认 300 秒，可由 USB_COPY_STALL_SEC 调整）。
 */
export async function copyFileAtomic(
  from: string,
  to: string,
  onProgress?: (copiedTotal: number) => void,
  totalBytes = 0,
): Promise<void> {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  const tmp = `${to}.part`;
  const metaFile = `${tmp}.meta`;
  const srcStat = await fs.promises.stat(from);
  const total = totalBytes || srcStat.size;

  // 断点续传：只有"同一个源文件（size + mtime 一致）+ .part 还在"才续
  let start = 0;
  try {
    const meta = JSON.parse(await fs.promises.readFile(metaFile, 'utf8')) as { src?: string; size?: number; mtimeMs?: number; boot?: string };
    if (
      meta.boot === USB_COPY_BOOT &&
      meta.src === from &&
      meta.size === srcStat.size &&
      meta.mtimeMs === srcStat.mtimeMs
    ) {
      const partStat = await fs.promises.stat(tmp);
      const partSize = Math.min(partStat.size, total);
      if (await partTailMatches(from, tmp, partSize)) start = partSize;
    }
  } catch {
    start = 0;
  }
  if (start <= 0) {
    start = 0;
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
  }
  await fs.promises.writeFile(metaFile, JSON.stringify({ src: from, size: srcStat.size, mtimeMs: srcStat.mtimeMs, total, boot: USB_COPY_BOOT }));

  const rate = Math.max(0, Number(config.usbCopyRateMbps) || 0) * 1024 * 1024;
  const stallMs = Math.max(30_000, Number(process.env.USB_COPY_STALL_SEC ?? 300) * 1000);
  let lastProgressAt = Date.now();
  let copied = start;
  onProgress?.(copied);
  const progress = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      copied += chunk.length;
      lastProgressAt = Date.now();
      onProgress?.(copied);
      this.push(chunk);
      cb();
    },
  });
  const rs = fs.createReadStream(from, { highWaterMark: 256 * 1024, ...(start > 0 ? { start } : {}) });
  const ws = fs.createWriteStream(tmp, { flags: start > 0 ? 'a' : 'w' });
  // 目标在 U 盘上时：每 5 秒确认目标目录还在（用户可能没推出就直接拔盘）
  const destDir = path.dirname(to);
  const destOnUsb = path.resolve(to).startsWith(`${path.resolve(MOUNT_DIR)}${path.sep}`);
  let checkingMount = false;
  const watchdog = setInterval(() => {
    if (Date.now() - lastProgressAt > stallMs) {
      rs.destroy(new Error(`拷贝卡住超过 ${Math.round(stallMs / 1000)} 秒（U 盘可能拔松/失效挂载）`));
      ws.destroy(new Error('拷贝卡住'));
      return;
    }
    if (destOnUsb && !checkingMount) {
      checkingMount = true;
      fs.promises
        .stat(destDir)
        .then(() => {
          checkingMount = false;
        })
        .catch(() => {
          checkingMount = false;
          // 没推出就拔盘：立刻中止（源文件不动，重新插上会从断点续传）
          rs.destroy(new Error('U 盘已拔出（没点推出直接拔的）。源文件安全，重新插上后会自动从断点续传'));
          ws.destroy(new Error('U 盘已拔出'));
        });
    }
  }, 5000);
  try {
    await pipeline(rs, new ThrottleStream(rate), progress, ws);
    const fh = await fs.promises.open(tmp, 'r+');
    try {
      await fh.sync(); // 数据真正落盘，否则拔盘会丢尾巴
    } finally {
      await fh.close();
    }
    await fs.promises.rename(tmp, to); // 原子改名：要么没有，要么完整
    // 落位后**再校验一次大小**（防止拔盘瞬间写到一半）：不一致就删掉这个坏文件、保留 .part，重新来过
    const [dstStat, srcStatNow] = await Promise.all([fs.promises.stat(to), fs.promises.stat(from)]);
    if (dstStat.size !== srcStatNow.size) {
      await fs.promises.rm(to, { force: true }).catch(() => undefined);
      throw new Error(`拷贝校验失败：目标 ${dstStat.size} 字节 ≠ 源 ${srcStatNow.size} 字节（U 盘可能被拔了一下）`);
    }
    await fs.promises.rm(metaFile, { force: true }).catch(() => undefined);
  } catch (e) {
    // ⚠️ 失败时**保留** .part（下次续传），只清掉 0 字节的残渣
    try {
      const st = await fs.promises.stat(tmp);
      if (st.size === 0) await fs.promises.rm(tmp, { force: true });
    } catch {
      /* 设备可能已拔 */
    }
    throw e;
  } finally {
    clearInterval(watchdog);
  }
}

/** 目标目录到底能不能写：写一个 4KB 探针（带超时）。失效挂载/只读盘会在这里暴露。 */
async function probeWritable(dir: string, timeoutMs = 8000): Promise<boolean> {
  // 生产路径（/mnt/usb/...）必须先确认 /mnt/usb 真的是个挂载点，
  // 否则 mkdir/write 会在 SD 卡上重建目录、把成品悄悄写到 SD 里去。
  if (path.resolve(dir).startsWith(`${path.resolve(MOUNT_DIR)}${path.sep}`)) {
    const mounted = (await listMountsAsync()).some((m) => m.target === MOUNT_DIR);
    if (!mounted) return false;
  }
  const probe = path.join(dir, '.ttdl-probe');
  const write = (async () => {
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(probe, 'ok');
    await fs.promises.unlink(probe).catch(() => undefined);
  })();
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    const ok = await Promise.race([write.then(() => true).catch(() => false), timeout]);
    return ok;
  } finally {
    if (timer) clearTimeout(timer);
  }
}


/* ------------------------------------------------------------------ */
/*  成品 → U 盘：逐个文件拷贝 + 状态 + 断电恢复                          */
/* ------------------------------------------------------------------ */

export type UsbCopyState = 'copying' | 'failed';
/** 正在/刚刚拷贝的文件状态（含进度）：fileId → copying / failed */
const copyJobs = new Map<number, { state: UsbCopyState; error?: string; copiedBytes: number; totalBytes: number }>();

/** 单个文件当前的拷贝状态（给文件清单显示） */
export function usbCopyStatus(fileId: number): UsbCopyState | null {
  return copyJobs.get(fileId)?.state ?? null;
}

/** 拷贝失败的详情（诊断用） */
export function usbCopyError(fileId: number): string | null {
  return copyJobs.get(fileId)?.error ?? null;
}

/** 拷贝进度（给文件清单显示"3.5G 里拷了多少"） */
export function usbCopyProgress(fileId: number): { copiedBytes: number; totalBytes: number } | null {
  const j = copyJobs.get(fileId);
  return j ? { copiedBytes: j.copiedBytes, totalBytes: j.totalBytes } : null;
}

/**
 * 把 SD 上还没搬到 U 盘的成品**逐个**搬过去：
 *   copyFileAtomic（`.part` → fsync → rename）→ **先更新数据库指向 U 盘** → 再删源文件。
 *
 * 断电安全性（用户要求验证的）：
 *   · 拷贝中途断电 → U 盘上只留 `xxx.part`（不会被当成成品；源文件完好），下次开机清掉 .part 重搬；
 *   · rename 完成但还没写库 → 下次巡检 `reconcileUsbCopies()` 会"认领"U 盘上那个完整文件；
 *   · 写库完成但还没删源 → 两边都有，记录已是 on_usb=1，下次不会重复搬（残留源文件由垃圾扫描报告）。
 *   · 任何一步失败 **都不删源文件**，下次巡检自动重试。
 */
export async function offloadToDir(destDir: string, srcDir = config.dirs.consumer): Promise<{ moved: number; bytes: number }> {
  // 防重入：拷几 GB 时可能跨好几个 10 秒巡检，不能让两轮同时拷同一个文件
  if (copyRunning) return { moved: 0, bytes: 0 };
  copyRunning = true;
  try {
    return await offloadLoop(destDir);
  } finally {
    copyRunning = false;
  }
}

let nextRetryAt = 0;
let lastProbeAt = 0;
let probeOk = false;

async function offloadLoop(destDir: string): Promise<{ moved: number; bytes: number }> {
  // 失败后冷却一会儿再试，避免"失败→立刻重拷→又失败"的死循环刷屏
  if (Date.now() < nextRetryAt) return { moved: 0, bytes: 0 };
  // 拷贝前先探一下目标目录可不可写（失效挂载/只读盘/空间不足会在这里暴露）
  if (Date.now() - lastProbeAt > 30_000) {
    lastProbeAt = Date.now();
    probeOk = await probeWritable(destDir);
    if (!probeOk) {
      logger.child('usb').warn(`目标目录不可写（${destDir}），先重置挂载再试`);
      resetUsbMount();
      lastProbeAt = 0;
      nextRetryAt = Date.now() + 30_000;
      return { moved: 0, bytes: 0 };
    }
  }
  let moved = 0;
  let bytes = 0;
  let rows: ReturnType<typeof filesRepo.list>['rows'];
  try {
    rows = filesRepo.list({ pageSize: 1000 }).rows;
  } catch {
    return { moved: 0, bytes: 0 };
  }
  for (const row of rows) {
    if (row.on_usb) continue;
    let totalBytes = 0;
    try {
      totalBytes = (await fs.promises.stat(row.path)).size;
    } catch {
      continue; // 源不在 → 可能已搬到 U 盘，交给 reconcile 认领
    }
    const to = path.join(destDir, path.basename(row.path));
    // U 盘上已经有同名且大小一致的完整文件 → 不重复拷，直接改记录、删 SD 上的源
    try {
      if (totalBytes > 0) {
        const st = await fs.promises.stat(to);
        if (st.isFile() && st.size === totalBytes) {
          filesRepo.markOnUsb(row.id, to);
          copyJobs.delete(row.id);
          await fs.promises.unlink(row.path).catch(() => undefined);
          moved += 1;
          bytes += totalBytes;
          continue;
        }
      }
    } catch {
      /* 继续正常拷贝 */
    }
    // 空间不够就别硬拷（会写坏 .part 或失败重试）
    try {
      const free = await freeOfAsync(destDir);
      if (totalBytes > 0 && free > 0 && free < totalBytes + 64 * 1024 * 1024) {
        copyJobs.set(row.id, {
          state: 'failed',
          error: `U 盘空间不足：需要 ${(totalBytes / 1024 ** 3).toFixed(2)} GiB，剩余 ${(free / 1024 ** 3).toFixed(2)} GiB`,
          copiedBytes: 0,
          totalBytes,
        });
        nextRetryAt = Date.now() + 60_000;
        logger.child('usb').warn(`U 盘空间不足，暂停拷贝（源文件保留）：需要 ${(totalBytes / 1024 ** 3).toFixed(2)} GiB`);
        return { moved, bytes };
      }
    } catch {
      /* df 失败就继续试 */
    }
    copyJobs.set(row.id, { state: 'copying', copiedBytes: 0, totalBytes });
    try {
      await copyFileAtomic(
        row.path,
        to,
        (copied) => {
          const j = copyJobs.get(row.id);
          if (j) j.copiedBytes = copied;
        },
        totalBytes,
      );
      const st = await fs.promises.stat(row.path);
      filesRepo.markOnUsb(row.id, to);       // ⚠️ 先写库（指向 U 盘），再删源
      copyJobs.delete(row.id);
      await fs.promises.unlink(row.path).catch(() => undefined);
      moved += 1;
      bytes += st.size;
      await sleep(Math.max(0, Number(config.usbCopyPauseMs) || 0));
    } catch (e) {
      const msg = (e as Error).message;
      copyJobs.set(row.id, { state: 'failed', error: msg, copiedBytes: 0, totalBytes });
      const hint = /ENOENT|ENOTCONN|EIO|ETIMEDOUT/.test(msg) ? '（U 盘可能没挂上/被拔了一下）' : '';
      logger.child('usb').warn(`拷贝到 U 盘失败（源文件保留）：${path.basename(row.path)}：${msg}${hint}`);
      // 先看目标是否还能写：
      //   · 能写 → 多半是瞬时错误（拔松一下又接上/路径刚重建），不折腾挂载，10 秒后重试；
      //   · 不能写 → 把 U 盘全部推出再重新挂载，冷却 30 秒，别死循环。
      const stillOk = await probeWritable(destDir);
      lastProbeAt = 0;
      if (stillOk) {
        nextRetryAt = Date.now() + 10_000;
      } else {
        resetUsbMount();
        nextRetryAt = Date.now() + 30_000;
      }
      return { moved, bytes };
    }
  }
  if (moved > 0) {
    logger.child('usb').mark('USB', `已拷贝 ${moved} 个成品到 U 盘（${(bytes / 1024 / 1024).toFixed(1)}MB）`, { moved, bytes });
  }
  return { moved, bytes };
}

/**
 * 断电恢复：文件已经完整落在 U 盘、但数据库还指着 SD（源被删掉了）→ 认领 U 盘上那个文件。
 * 返回认领的数量。
 */
export function reconcileUsbCopies(destDir: string, sdConsumerDir = config.dirs.consumer): number {
  let fixed = 0;
  let rows: ReturnType<typeof filesRepo.list>['rows'];
  try {
    rows = filesRepo.list({ pageSize: 1000 }).rows;
  } catch {
    return 0;
  }
  const destPrefix = `${path.resolve(destDir)}${path.sep}`;
  for (const row of rows) {
    const base = path.basename(row.path);
    const onUsb = path.join(destDir, base);
    const onSd = path.join(sdConsumerDir, base);
    // ⓪ 记录说"已在 U 盘"，但路径根本不在当前 U 盘目录（典型：旧 /media/mypi/upo 残留，文件其实在 SD）
    //    → 标回"待拷贝"（路径保留），下一轮正常搬到 /mnt/usb，拷完才删 SD 上的那份
    if (row.on_usb && !path.resolve(row.path).startsWith(destPrefix) && fs.existsSync(row.path)) {
      filesRepo.resetUsb(row.id, row.path);
      fixed += 1;
      continue;
    }
    // ① U 盘上有同名文件 → 记录指向它（修复"记录指向旧挂载点 /media/... "的情况）
    if (fs.existsSync(onUsb)) {
      const stat = (() => {
        try {
          return fs.statSync(onUsb);
        } catch {
          return null;
        }
      })();
      if (stat && stat.isFile() && stat.size > 0) {
        if (!fs.existsSync(row.path) || path.resolve(row.path) !== path.resolve(onUsb)) {
          filesRepo.markOnUsb(row.id, onUsb);
          fixed += 1;
        }
        continue;
      }
    }
    // ② 记录说在 U 盘、但文件不在了（旧挂载点被清理/拔盘）→ 若 SD 源还在，改回"待拷贝"重新搬
    if (row.on_usb && !fs.existsSync(row.path) && fs.existsSync(onSd)) {
      filesRepo.resetUsb(row.id, onSd);
      fixed += 1;
    }
  }
  if (fixed > 0) logger.child('usb').mark('USB', `U 盘记录自愈：修正/重置 ${fixed} 条（旧挂载点或路径失效）`);
  return fixed;
}

/**
 * 异步版：清掉 U 盘上没写完的 `.part`（有 .part 说明那次拷贝没完成，源文件一定还在）。
 * 巡检用 —— 异步 I/O，U 盘卡死也不会阻塞事件循环。
 */
export async function cleanupPartialsAsync(destDir: string): Promise<number> {
  let removed = 0;
  try {
    const names = await fs.promises.readdir(destDir);
    for (const name of names) {
      if (!name.endsWith('.part')) continue;
      const partPath = path.join(destDir, name);
      const metaFile = `${partPath}.meta`;
      try {
        const meta = JSON.parse(await fs.promises.readFile(metaFile, 'utf8')) as { src?: string; boot?: string };
        if (meta.boot === USB_COPY_BOOT && meta.src && fs.existsSync(meta.src)) continue;
      } catch {
        /* 没 meta：按垃圾清掉 */
      }
      try {
        await fs.promises.unlink(partPath);
        await fs.promises.rm(metaFile, { force: true }).catch(() => undefined);
        removed += 1;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  if (removed > 0) logger.child('usb').mark('USB', `清理 U 盘上未完成的临时文件 ${removed} 个`);
  return removed;
}

/** 异步版：U 盘记录自愈（逻辑同 reconcileUsbCopies，全部用异步 fs） */
export async function reconcileUsbCopiesAsync(destDir: string, sdConsumerDir = config.dirs.consumer): Promise<number> {
  let fixed = 0;
  let rows: ReturnType<typeof filesRepo.list>['rows'];
  try {
    rows = filesRepo.list({ pageSize: 1000 }).rows;
  } catch {
    return 0;
  }
  const destPrefix = `${path.resolve(destDir)}${path.sep}`;
  const exists = async (p: string): Promise<boolean> => {
    try {
      await fs.promises.stat(p);
      return true;
    } catch {
      return false;
    }
  };
  for (const row of rows) {
    const base = path.basename(row.path);
    const onUsb = path.join(destDir, base);
    const onSd = path.join(sdConsumerDir, base);
    if (row.on_usb && !path.resolve(row.path).startsWith(destPrefix) && (await exists(row.path))) {
      filesRepo.resetUsb(row.id, row.path);
      fixed += 1;
      continue;
    }
    if (await exists(onUsb)) {
      try {
        const stat = await fs.promises.stat(onUsb);
        if (stat.isFile() && stat.size > 0) {
          if (!(await exists(row.path)) || path.resolve(row.path) !== path.resolve(onUsb)) {
            filesRepo.markOnUsb(row.id, onUsb);
            fixed += 1;
          }
          continue;
        }
      } catch {
        /* ignore */
      }
    }
    if (row.on_usb && !(await exists(row.path)) && (await exists(onSd))) {
      filesRepo.resetUsb(row.id, onSd);
      fixed += 1;
    }
  }
  if (fixed > 0) logger.child('usb').mark('USB', `U 盘记录自愈：修正/重置 ${fixed} 条（旧挂载点或路径失效）`);
  return fixed;
}

/** 断电恢复：清掉 U 盘上没写完的 `.part`（有 .part 说明那次拷贝没完成，源文件一定还在） */
export function cleanupPartials(destDir: string): number {
  let removed = 0;
  try {
    for (const name of fs.readdirSync(destDir)) {
      if (!name.endsWith('.part')) continue;
      const partPath = path.join(destDir, name);
      const metaFile = `${partPath}.meta`;
      // 有 meta 且源文件还在 → 是断点续传的"半成品"，保留
      try {
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as { src?: string; boot?: string };
        // 只保留"本次进程启动后产生、且源文件还在"的半成品（可安全续传）；
        // 断电/重启留下的 .part 一律清掉，避免把没刷盘的半截数据拼进成品。
        if (meta.boot === USB_COPY_BOOT && meta.src && fs.existsSync(meta.src)) continue;
      } catch {
        /* 没 meta：不认识，按垃圾清掉 */
      }
      try {
        fs.unlinkSync(partPath);
        try {
          fs.rmSync(metaFile, { force: true });
        } catch {
          /* ignore */
        }
        removed += 1;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* 目录不存在等 */
  }
  if (removed > 0) logger.child('usb').mark('USB', `清理 U 盘上未完成的临时文件 ${removed} 个`);
  return removed;
}

/** U 盘挂载时：把 SD 上的旧成品补搬到 U 盘 */
export async function offloadArchivedToUsb(): Promise<{ moved: number; bytes: number }> {
  const dest = await usbTargetDirAsync('xiaofeizhe_downd');
  if (!dest) return { moved: 0, bytes: 0 };
  if (path.resolve(dest) === path.resolve(config.dirs.consumer)) return { moved: 0, bytes: 0 };
  return offloadToDir(dest);
}

let lastResetAt = 0;
let cached: UsbState = { present: false, mounted: false };
let timer: NodeJS.Timeout | null = null;

export function getCachedUsbState(): UsbState {
  return cached;
}

/** 每 10 秒巡检：自动挂载 + 剪切归档资源 + 刷新状态（供前端轮询显示） */
export function startUsbWorker(): void {
  if (timer) return;
  // ⚠️ 全部改成**异步**巡检：U 盘拔松/卡住时，lsblk/findmnt/df/umount 这些子进程
  //    如果同步执行会把 Node 事件循环卡死（网页直接打不开）。异步版即使子进程挂住，
  //    事件循环也照常跑（下一轮巡检发现上一次没跑完就跳过）。
  let busy = false;
  const tick = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      const s = await getUsbStateAsync();
      // 盘被拔掉 → 清除"刚弹出"的记忆，并把 /mnt/usb 上的失效挂载清掉（否则下次插会变 upo1）
      if (!s.present) {
        lastEjectedDevice = null;
        const stillMounted = (await listMountsAsync()).some((m) => m.target === MOUNT_DIR);
        if (stillMounted) {
          await runQuiet('umount', ['-l', MOUNT_DIR], 5000);
          logger.child('usb').mark('USB', `U 盘已拔出，清理失效挂载点 ${MOUNT_DIR}`);
        }
      }
      const prevMounted = cached.mounted;
      if (!s.mounted && s.device && s.device === lastEjectedDevice) {
        // 用户刚手动弹出的盘：巡检**不要**又自动挂回去
        cached = s;
      } else {
        cached = await autoMountAsync();
      }
      // 重复挂载 / 失效挂载 / 挂在 /media 下（权限不可控）→ 全部推出后重新挂到 /mnt/usb
      if (cached.needsReset && !copyRunning && Date.now() - lastResetAt > 30_000) {
        lastResetAt = Date.now();
        logger.child('usb').mark('USB', `检测到 U 盘挂载异常（挂载点：${(cached.mounts ?? []).join('、') || '?'}），全部推出后重新挂载`);
        cached = await resetUsbMountAsync();
      }
      if (cached.mounted) {
        if (!prevMounted) logger.child('usb').mark('USB', `检测到外部盘并挂载：${cached.device}（${cached.label ?? ''}）`);
        const dest = await usbTargetDirAsync('xiaofeizhe_downd');
        if (dest) {
          // 断电恢复顺序：先清没写完的 .part → 认领"已完整但没写库"的 → 再补搬剩下的
          await cleanupPartialsAsync(dest);
          await reconcileUsbCopiesAsync(dest, config.dirs.consumer);
        }
        void offloadArchivedToUsb().catch((e) => logger.child('usb').warn(`补搬成品到 U 盘失败：${(e as Error).message}`));
      }
    } catch (e) {
      logger.child('usb').warn(`USB 巡检异常：${(e as Error).message}`);
    } finally {
      busy = false;
    }
  };
  void tick();
  timer = setInterval(() => {
    void tick();
  }, 10_000);
}

export function stopUsbWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
