/**
 * 与后端契约严格一致的类型定义。
 * 来源：ttdownload-web/docs/API.md（唯一权威契约），字段名不允许自行改动。
 */

export type ModuleId = 'transmission' | 'aria2' | 'webvideo'

export type TaskStatus =
  | 'waiting' // 已入统一等待队列（受 10G 门控/并发限制）
  | 'parsing' // 解析元数据中（webvideo/种子）
  | 'downloading'
  | 'paused'
  | 'archiving' // 归档（打包/命名/VLT 标记）
  | 'encrypting' // 加密发布
  | 'completed' // 已发布到消费者目录
  | 'failed'
  | 'cancelled'

export interface FormatOption {
  id: string // yt-dlp format id
  ext: string // mp4 / mkv / webm ...
  resolution: string // 1080p / 720p / audio ...
  label: string // 展示文案，如 "1080P · MP4 · 235 MB"
  filesize?: number | null
  vcodec?: string | null
  acodec?: string | null
}

export interface TaskMeta {
  thumbnail?: string | null
  durationSec?: number | null
  author?: string | null
  resolution?: string | null
  format?: string | null
  formats?: FormatOption[]
  files?: string[] // 种子内被选中的文件
}

export interface Task {
  id: number
  module: ModuleId
  title: string
  platform?: string | null // YouTube / Bilibili / BT / URL ...
  url?: string | null
  status: TaskStatus
  progress: number // 0-100
  speedBps: number
  etaSec: number | null
  totalBytes: number // 0 = 未知
  downloadedBytes: number
  expectBytes: number // 入队时预估大小（用于空间门控）
  outputPath?: string | null // 模块内下载路径
  publishedName?: string | null // 发布后的文件名（如 oqq12）
  error?: string | null // 面向用户的中文失败原因
  meta?: TaskMeta | null
  /** 原始 payload：BT 的「归档发布子任务」靠 payload.harvest 识别 */
  payload?: Record<string, unknown> | null
  createdAt: string
  updatedAt: string
  startedAt?: string | null
  finishedAt?: string | null
}

export interface PublishedFile {
  /** 磁盘上文件是否还在（安卓下载完成后会被删除，记录仍保留）—— false 时不可下载 */
  available: boolean
  id: number
  name: string // 发布文件名（无后缀密文，如 oqq12）
  title: string // 人类可读标题
  module: ModuleId
  /** 封装格式（ZIP / MP4 / MKV / AVI / RMVB / WMV…） */
  container?: string | null
  /** U 盘状态：on_usb=已在 U 盘 / copying=正在拷贝 / error=拷贝失败 */
  usbStatus?: 'on_usb' | 'copying' | 'error' | null
  usbProgress?: { copiedBytes: number; totalBytes: number } | null
  sizeBytes: number
  createdAt: string
  downloadUrl: string // 管理端下载地址：/api/files/<id>/download（不鉴权）
  androidDownloadUrl?: string // 安卓端下载地址：/api/android/download/<id>（需 X-Auth-Token，仅供参考/复制）
  downloaded: boolean // 是否已被安卓上报下载完成
  downloadedAt?: string | null
  androidDownloads?: number // 安卓端已开始下载的次数
  lastAndroidDownloadAt?: string | null // 安卓端最后一次开始下载的时间
  webDownloads?: number // 网页端（本机）下载次数
  lastWebDownloadAt?: string | null // 网页端最后一次下载的时间
  waitingSec?: number // 发布至今等待秒数（待下载清单用）
  /** 播放文件状态：正在解密 / 已有解密产物可直接播放；null = 不显示 */
  playStatus?: 'decrypting' | 'ready' | null
}

export interface Settings {
  maxConcurrent: number // 1/2/3/5/10，默认 3
  defaultQuality: string // 默认 1080p
  defaultFormat: string // 默认 mp4
  downloadRoot: string // 默认 /ttdownload（改后需重启）
  reserveFreeBytes: number // 默认 10 GiB
  maxSpeedBps: number // 0=不限速
  requestTimeoutSec: number // 默认 30
  autoRetry: number // 默认 2
  theme: 'light' | 'dark' | 'system'
  /** 「眼睛」开关：是否显示下载文件的原始名字（默认 false=显示 ****） */
  showFileNames: boolean
  encryptPassword: string // GET 时返回掩码 '******'；PUT 传新值才修改
  moduleConcurrency: { transmission: number; aria2: number; webvideo: number }
  /** BT：只挑视频 + 多视频挑同类 + 打包阈值 */
  btSelect: {
    /** 单个文件小于它 -> 多个小文件合成一个 zip；大于等于它 -> 一个一个单独走 */
    smallFileMaxBytes: number
    /** 体积相差多少倍就算"异类" */
    bigRatio: number
    /** 情况3：最大的不到这个字节数时，"一堆小文件"优先 */
    smallCeilingBytes: number
    /** 情况3：小文件至少几个 */
    manySmallCount: number
  }
  /** BT 种子超时策略：交给 transmission 后 12 小时内不干涉 */
  btPolicy: {
    checkAfterHours: number
    minProgressPercent: number
    graceHours: number
  }
  aria2Rpc: { host: string; port: number; secret: string }
  transmissionRpc: { host: string; port: number; user: string; password: string }
  ytdlpPath: string // 默认 yt-dlp
  ffmpegPath: string // 默认 ffmpeg
  webvideoCookiesFile: string // 服务器上 cookies.txt 路径，''=未设置（会员/登录视频需要）
  webvideoCookiesFromBrowser: string // '' | 'chrome' | 'chromium' | 'edge' | 'firefox' | 'brave' | 'opera' | 'vivaldi' | 'safari'
  webvideoExtraArgs: string // 追加给 yt-dlp 的额外参数（空格分隔），''=无
  cookieHarvestEnabled: boolean // 自动获取访客 cookies：用服务器上的无头浏览器抓「不需要登录」的站点 cookies（抖音/TikTok 必需）
  transcodeQuality: string // 预留
  autoDeleteAfterReport: boolean // 安卓上报后是否删除（默认 true）
  clearLogsAfterReport: boolean // 下载诊断报告成功后是否清空已收集的历史日志（默认 false）
  /** BT 出清机制（长时间无资源/停滞/极慢 -> 清理任务与 incomplete 目录） */
  update: {
    /** 自动检查/自动升级总开关 */
    enabled: boolean
    /** 定时检查间隔（分钟） */
    intervalMin: number
    /** 开机后延迟多久做第一次检查（秒） */
    bootDelaySec: number
  }
}

/* --------------------------- 自动更新（自升级） --------------------------- */

export interface UpdateCommit {
  sha: string
  subject: string
  at: string
}

export type UpdatePhase = 'idle' | 'checking' | 'paused' | 'updating' | 'done' | 'failed' | 'unavailable'

export interface UpdateResult {
  ok: boolean
  fromVersion: string | null
  toVersion: string | null
  fromCommit: string | null
  toCommit: string | null
  at: string
  message: string
  rolledBack: boolean
}

export interface UpdateStatus {
  /** 当前版本（package.json 的 SemVer） */
  currentVersion: string
  /** 远端版本（检查成功后才有） */
  latestVersion: string | null
  currentCommit: string | null
  currentCommitSubject: string | null
  latestCommit: string | null
  /** 远端比本地多几个提交 */
  behind: number
  /** 有更新（版本更高，或有新提交） */
  available: boolean
  /** 远端版本号更高 */
  versionNewer: boolean
  /** 大版本升级（可能不兼容） */
  majorBump: boolean
  /** 有新提交但没抬版本号（按规范不自动升） */
  versionUnchanged: boolean
  commits: UpdateCommit[]
  remote: string
  branch: string
  repoReady: boolean
  checkedAt: string | null
  error: string | null
  phase: UpdatePhase
  message: string
  lastResult: UpdateResult | null
  logTail: string
  autoEnabled: boolean
  intervalMin: number
  bootDelaySec: number
  serviceName: string
  /** 正在下载/等待的任务数（升级会先暂停它们） */
  activeTasks: number
  /** 上一次自动升级的尝试 */
  lastAttempt: {
    at: string
    target: string
    fromVersion: string
    ok: boolean | null
    message?: string
  } | null
  /** 自动升级被"冷却"挡住的原因（null = 没被挡） */
  autoApplySkipReason: string | null
  /** 手动升级命令（页面一键复制） */
  manualCommand: string
  /** 部署目录绝对路径（页面显示，避免 `~/...` 有歧义） */
  rootDir: string
}

/** 单个站点的「访客 cookies 自动获取」状态 */
export interface CookieHarvestSite {
  id: string // douyin / tiktok / bilibili / youtube / instagram / x
  name: string // 中文名
  auto: boolean // 是否启用自动抓取
  hasCookies: boolean // 是否已经抓过并存下来了
  cookieCount: number // 抓到了多少条 cookie
  ageMinutes: number | null // 多久之前抓的（分钟）；null = 没抓过
  url: string // 抓取时打开的页面
  /** 是否需要无头浏览器（false = 纯 HTTP 接口就能拿到，没装 chromium 也不影响） */
  needsBrowser: boolean
  /** 这批 cookies 是怎么来的：http=纯 HTTP 接口（最快）/ browser=无头浏览器 */
  via: 'http' | 'browser' | null
}

/** 自动获取访客 cookies 的总体状态（GET /api/webvideo/cookies/harvest） */
export interface CookieHarvestStatus {
  enabled: boolean // 设置里的开关（cookieHarvestEnabled）
  chromium: string | null // 探测到的浏览器路径，null = 服务器上没装
  available: boolean // enabled 且至少有一条可用途径（HTTP 接口或浏览器）
  harvestSites: string[] // 目前启用自动抓取的站点 id，如 ["douyin","tiktok"]
  hint: string // 后端写好的中文说明（直接展示）
  sites: CookieHarvestSite[]
}

/** 一次抓取的元信息（POST /api/webvideo/cookies/harvest 返回的 meta） */
export interface CookieHarvestMeta {
  site: string
  name: string
  url: string
  file: string
  fetchedAt: string
  cookieCount: number
  cookieNames: string[]
  ua: string
}

/** yt-dlp cookies 状态（GET/POST/DELETE /api/webvideo/cookies） */
export interface CookiesStatus {
  cookiesFile: string // 当前生效的 cookies 文件绝对路径（可能来自设置或默认路径）
  defaultPath: string // 服务器默认路径（DOWNLOAD_ROOT/state/cookies.txt）
  exists: boolean
  sizeBytes: number
  updatedAt: string | null // ISO 时间
  fromBrowser: string // 设置里的“从浏览器读取”，''=未启用
  valid: boolean // 结构是否可用（warnings 为空才算 true）
  warnings: string[] // 需要用户处理的问题（可直接展示；为空才算结构正常）
  notes: string[] // 提示性说明（多账号提醒、会过期等，不影响可用性）
  /**
   * 这份 cookies.txt 覆盖了哪些站点（按域名），以及各站点是否「能自动获取、不用人工导出」。
   * 用户最常见的困惑就是「我传了 Google 的 cookies，为什么抖音还是不行」——cookies 按站点隔离。
   */
  sites: { domain: string; count: number; auto: boolean; note: string }[]
  /** 自动获取访客 cookies 的总体情况（同 GET /api/webvideo/cookies/harvest；后端可能返回 null） */
  harvest: CookieHarvestStatus | null
  /** 结构统计（只在 exists=true 时有意义） */
  stats: {
    total: number // cookie 条数
    byDomain: Record<string, number> // 域名分布，例如 { 'youtube.com': 12 }
    keys: Record<string, boolean> // 关键 cookie 是否存在，例如 SID / __Secure-1PSID / LOGIN_INFO
    expiredCount: number // 已过期条数
    hasHeader: boolean // 是否有 "# Netscape HTTP Cookie File" 头
    hasGoogleDomain: boolean // 是否含 google.com 的 cookie
    hasYoutubeDomain: boolean // 是否含 youtube.com 的 cookie
  }
}

/** BT 出清检查结果（/api/bt/stale 预览、/api/bt/evict 执行） */
export interface BtStaleCandidate {
  taskId: number
  torrentId: number | null
  title: string
  ageHours: number
  percent: number
  rateBps: number
  etaSec: number
  peers: number
  decision: 'evict' | 'salvage' | 'keep'
  reason: string
  detail: string
}

/** SSE event: space（空间已腾挪广播） */
export interface SpaceFreedEvent {
  bytes: number
  reason: string
  at?: string
  detail?: unknown
}

export interface BtEvictSummary {
  checked: number
  evicted: number
  salvaged: number
  kept: number
  freedBytes: number
  candidates: BtStaleCandidate[]
}

export interface Stats {
  todayTasks: number
  /** 今天完成的**下载**任务（不含扫货产生的归档发布子任务） */
  todayCompleted: number
  /** 今天完成的归档发布子任务 */
  todayPublished: number
  /** 真·下载中（downloading/parsing）；归档/加密算在 publishing */
  downloading: number
  /** 正在归档 → 加密 → 发布（BT 扫货的子任务） */
  publishing: number
  waiting: number
  failed: number
  totalDownloadedBytes: number
  /** 所有任务行数（含发布子任务）；显示"我有多少任务"请用 downloadTasks */
  totalTasks: number
  /** 下载任务数（不含归档发布子任务） */
  downloadTasks: number
  /** 归档发布子任务数 */
  publishTasks: number
  successRate: number // 0-1
  perPlatform: { platform: string; count: number }[]
  daily: { date: string; count: number; bytes: number }[]
  recentTasks: Task[]
}

export interface BtTorrentBrief {
  id: number
  status: number
  statusText: string
  error: number
  errorString: string
  /** 界面直接用的一句话状态（有错误时为「错误：xxx」） */
  stateText: string
  percentDone: number
  rateDownload: number
  eta: number
  totalSize: number
  leftUntilDone: number
  peersConnected: number
}

export interface BtTorrentFileDetail {
  index: number
  name: string
  length: number
  bytesCompleted: number
  wanted: boolean
}

export interface BtTorrentDetail extends BtTorrentBrief {
  files: BtTorrentFileDetail[]
}

export interface BtSeedDetail {
  /** 标题（种子名/任务标题；隐私开关关闭时是 ****） */
  title?: string
  seed?: SeedItem
  task: { id: number; status: string; error?: string | null; progress: number; speedBps: number; module?: string } | null
  torrent: BtTorrentDetail | null
}

export interface SeedItem {
  id: number
  name: string // 种子文件名
  path: string // btzhongzi_nodownd 下的路径
  status: 'pending' | 'queued' | 'downloading' | 'done' | 'failed'
  sizeBytes: number // 视频+图片总大小（0=未解析）
  fileCount: number // 选中的文件数
  taskId?: number | null
  error?: string | null
  /** 实时带上 transmission(9091) 的状态 */
  bt?: BtTorrentBrief | null
}

export interface SystemDisk {
  path: string
  totalBytes: number
  freeBytes: number
  usedBytes: number
  /** 预留：留给"归档/加密/发布"等文件操作周转（不参与新下载） */
  reserveBytes: number
  /** 可用于下载 = 系统可用 − 预留 */
  usableBytes: number
  /** 运行中任务已"预计占用"的空间（调度器放行新任务时会扣掉） */
  reservedBytes?: number
  /** 实际还能不能再放行新任务 = usableBytes − reservedBytes */
  admittableBytes?: number
}

export interface ToolStatus {
  ok: boolean
  version?: string | null
}

export interface SystemStatus {
  disk: SystemDisk
  db: { path: string; sizeBytes: number; ok: boolean }
  dirs: Record<string, string>
  tools: {
    aria2: ToolStatus
    transmission: ToolStatus
    ytdlp: ToolStatus
    ffmpeg: ToolStatus
    openssl: ToolStatus
  }
  version: string
  node: string
}

export interface UsbStatus {
  present: boolean
  mounted: boolean
  device?: string
  mountpoint?: string
  fstype?: string
  label?: string
  sizeBytes?: number
  freeBytes?: number
  lastError?: string
}

export interface HealthStatus {
  ok: boolean
  version?: string
  uptimeSec?: number
}

/** 错误统一格式（docs/API.md §0） */
export interface ApiErrorBody {
  error: { code: string; message: string }
}

/* ------------------------------ 鉴权 ------------------------------ */

/**
 * 当前登录状态（GET /api/auth/me、POST /api/auth/login）。
 * 服务端未配置账号密码时 enabled=false，此时 authenticated 恒为 true（无需登录）。
 */
export interface AuthStatus {
  /** 服务端是否配置了账号密码 */
  enabled: boolean
  authenticated: boolean
  username: string | null
  /** 会话有效期（小时） */
  sessionHours: number
}

export interface TaskListResponse {
  items: Task[]
  total: number
  page: number
  pageSize: number
  /**
   * 与 total **同一套筛选条件**下的统计口径。
   * download = 种子/直链/视频下载任务；publish = BT 扫货产生的「归档→加密→发布」子任务。
   * （页面头部用它把 total 解释清楚，避免"下载任务"标题下数出一堆发布子任务）
   */
  summary?: {
    byStatus: Record<string, number>
    download: number
    publish: number
  }
}

/** 批量操作的逐条结果（任务列表「全选 → 暂停/恢复/重试/取消/删除」用） */
export interface TaskBulkResultItem {
  id: number
  ok: boolean
  /** 失败原因（如「当前状态「completed」不能暂停」） */
  message?: string
}

export interface TaskBulkResult {
  ok: boolean
  action: TaskAction
  total: number
  succeeded: number
  failed: number
  results: TaskBulkResultItem[]
}

/* ---------------- 「扫描与清理垃圾」 ---------------- */

export interface JunkItem {
  path: string
  name: string
  sizeBytes: number
  mtimeMs: number
  reason: string
}

export interface JunkCategory {
  key: string
  label: string
  description: string
  /** 是否参与"一键清理"（false = 只报告） */
  autoClean: boolean
  /** RPC 拿不到、本次跳过（不算垃圾） */
  skipped: boolean
  items: JunkItem[]
  totalBytes: number
}

export interface JunkReport {
  scannedAt: string
  categories: JunkCategory[]
  junkBytes: number
  junkCount: number
  breakdown: { dir: string; label: string; bytes: number; exists: boolean }[]
  fileListing: {
    dir: string
    label: string
    files: { path: string; name: string; sizeBytes: number; mtimeMs: number }[]
    total: number
    truncated: boolean
  }[]
}

export interface CleanJunkResult {
  deleted: number
  freedBytes: number
  errors: string[]
}

/* ---------------- 播放器 ---------------- */

export interface PlayItemInfo {
  index: number
  name: string
  sizeBytes: number
  state: 'pending' | 'remuxing' | 'ready' | 'failed'
  ready: boolean
  error: string | null
}

export interface PlayJobInfo {
  id: string
  fileId: number
  state: 'decrypting' | 'extracting' | 'ready' | 'failed'
  progress: number
  error: string | null
  items: PlayItemInfo[]
  playable: boolean
  sizeBytes: number
}

/** 列表页的状态筛选：「已发布」与「待下载」已合并成一个列表，用这个区分 */
export type FileStatusFilter = 'all' | 'pending' | 'downloaded'
/** 各状态计数（筛选徽章 + 「等待最久」用） */
export interface FileCounts {
  all: number
  pending: number
  downloaded: number
  /** 全量待下载里最早那一个的创建时间（ISO）；没有则为 null */
  oldestPendingAt: string | null
}

export interface FileListResponse {
  items: PublishedFile[]
  total: number
  totalBytes: number
  counts?: FileCounts
}

/** 批量删除结果（POST /api/files/bulk-delete） */
export interface BulkDeleteResult {
  ok: boolean
  requested: number
  deleted: number
  deletedFiles: number
  withFile: boolean
  failed: { id: number; error: string }[]
}

/** 待下载清单（GET /api/files/pending）：已完成加密归档、安卓端还没取走的成品 */
export interface PendingFilesResponse {
  items: PublishedFile[]
  total: number
  totalBytes: number
  oldestWaitingSec: number // 等待最久的文件已等待秒数（无数据时为 0）
  generatedAt: string // 清单生成时间（ISO）
}

export interface ParseResult {
  platform: string
  title: string
  thumbnail: string | null
  durationSec: number | null
  author: string | null
  formats: FormatOption[]
  defaultFormatId: string
  expectedBytes: number
  /** 解析受限于登录/会员/年龄等原因时为 true（仍可强行加入队列，下载时会自动多方式尝试） */
  degraded?: boolean
  /** degraded 时的具体原因 */
  parseError?: string
}

export interface Aria2SubmitResponse {
  created: number
  tasks: Task[]
  skipped?: { url: string; reason: string }[]
}

export interface Aria2Status {
  running: boolean
  rpc: { host: string; port: number }
  version?: string
  pending: number
}

export interface BtUploadResponse {
  zipName: string
  extracted: number
  seeds: SeedItem[]
}

export interface BtStatus {
  running: boolean
  rpc: { host: string; port: number }
  version?: string
}

/** transmission 自身会话信息（GET /api/bt/proxy 的 transmission 字段） */
export interface BtProxyTransmissionInfo {
  /** RPC 是否连得上 */
  reachable: boolean
  /** transmission 版本，连不上时为 null */
  version: string | null
  /** RPC 监听地址（默认只监听本机回环地址） */
  rpcHost: string
  /** RPC 端口（通常是 9091） */
  rpcPort: number
  /** RPC 用户名（密码后端绝不外传，只用于提示用户 WebUI 登录时填什么） */
  rpcUser: string
  /** 是否要求用户名密码：false = 谁能连上谁就能控制，暴露到公网极危险；null = 未知 */
  authRequired: boolean | null
  /**
   * authRequired 是怎么来的：
   * session-get = transmission 自己报的；probe = 后端不带凭据访问 WebUI 探测（401 即需要密码）；
   * unknown = 两种都没拿到，无法判断
   */
  authRequiredSource: 'session-get' | 'probe' | 'unknown'
  /** 是否启用 RPC 白名单；null = 未知 */
  whitelistEnabled: boolean | null
  /** BT 监听端口；null = 未知 */
  peerPort: number | null
}

/**
 * transmission 反向代理（远程访问 9091）开关状态。
 * GET /api/bt/proxy 与 POST /api/bt/proxy 返回同一结构。
 */
export interface BtProxyStatus {
  /** 开关是否可用（脚本存在 & nginx 可用） */
  available: boolean
  /** 当前是否已开启 */
  enabled: boolean
  /** 子路径，默认 /transmission */
  subPath: string
  /** 反代目标，形如 主机:端口（默认指向 transmission 的 RPC 端口） */
  target: string
  /** 开启后给用户直接访问的地址，形如 http(s)://<域名>/<子路径>/web/；取不到时为 null */
  url: string | null
  /** RPC 地址，形如 http(s)://<域名>/<子路径>/rpc；取不到时为 null */
  rpcUrl: string | null
  /**
   * url 的可信度：public_base_url（.env 显式配置，最准）/ forwarded（经过反向代理，准）/
   * guessed（你是直连应用端口访问的，按 nginx 默认端口推断，可能不准）/ none（拿不到地址）
   */
  urlSource: 'public_base_url' | 'forwarded' | 'guessed' | 'none'
  /** urlSource 的中文说明（guessed 时前端应提示可能不准） */
  urlHint: string
  /** 生成的 nginx 配置文件（snippet）路径 */
  snippet: string
  /** 被插入 include 的 nginx 配置文件路径 */
  serverFile: string
  /** 形如 "nginx version: nginx/1.24.0" */
  nginxVersion: string
  /** nginx 服务是否在运行：false = 配置写对了但外网照样打不开（需先 systemctl start nginx）；null = 判断不了 */
  nginxRunning: boolean | null
  /**
   * 实测结论：反代地址是否真的能访问到 transmission（true=已到达 / false=没转发成功 / null=未开启）。
   * 「配置写进去了」不等于「能访问」—— 这一项才是开关是否真的生效的标准。
   */
  verified: boolean | null
  /** 实测说明（例如「HTTP 401（… 已到达 transmission）」或「连不上 …」） */
  verifyDetail: string
  /** 不能自动配置时的原因（'' 表示正常） */
  reason: string
  /** 反代开关脚本路径 */
  scriptPath: string
  /** 脚本是否存在于服务器上 */
  scriptFound: boolean
  /** 当前 nginx 里所有已生效的子路径，如 ["/bt","/transmission"] */
  enabledSubPaths: string[]
  /** transmission 会话信息 */
  transmission: BtProxyTransmissionInfo
  /** 后端已经写好的中文警告（原样展示，不要改写） */
  warnings: string[]
}

/** nginx 反代配置预览（GET /api/bt/proxy/preview，不修改任何文件） */
export interface BtProxyPreview {
  /** 将要写入的 nginx 配置全文 */
  config: string
  /** 要插入 server 块的那一行 include */
  include: string
}

export interface SeedListResponse {
  items: SeedItem[]
}

export interface PlatformListResponse {
  platforms?: string[]
  items?: string[]
}

export type TaskAction = 'pause' | 'resume' | 'cancel' | 'retry' | 'delete'
export type SeedAction = 'enqueue' | 'delete' | 'refresh'
export type TestTool = 'aria2' | 'transmission' | 'ytdlp'
export type ThemeMode = 'light' | 'dark' | 'system'

/* ------------------------------ SSE 事件 ------------------------------ */

export interface SseTaskEvent extends Partial<Task> {
  id: number
}

export interface SseFileEvent {
  action: string
  file?: PublishedFile
  id?: number
}

export interface SseLogEvent {
  level: string
  message: string
  at: string
}

export interface TaskQuery {
  module?: ModuleId | ''
  status?: string
  q?: string
  sort?: string
  page?: number
  pageSize?: number
  /** download = 下载任务；publish = 归档发布子任务 */
  kind?: 'download' | 'publish'
}

/* ------------------------------ 日志 / 调试 ------------------------------ */

/** 日志级别（error 最严重，trace 最啰嗦） */
export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace'

/** 日志尾部内容（GET /api/system/logs） */
export interface LogsTail {
  file: string // 当前日志文件绝对路径
  dir: string // 日志目录
  files: { name: string; sizeBytes: number; mtime: string }[] // 目录内全部日志文件（最新在前）
  debugMode: boolean // 是否开启 Debug 模式（记录外部命令 argv / 退出码 / stdout 摘要）
  logLevel: LogLevel // 当前落盘日志级别
  markers: { marker: string; description: string }[] // 全部标记及含义
  usedMarkers: string[] // 日志里已出现过的标记
  lines: string[] // 原始日志行，最新在最后
}

/** 调试开关状态（GET/POST /api/system/debug，即 LogsTail 去掉 lines） */
export interface DebugStatus {
  file: string
  dir: string
  files: { name: string; sizeBytes: number; mtime: string }[]
  debugMode: boolean
  logLevel: LogLevel
  markers: { marker: string; description: string }[]
  usedMarkers: string[]
}

/* --------------------------- 问题反馈 / 诊断报告 --------------------------- */

/** 单项可下载报告（GET /api/system/report/list → items[]） */
export interface ReportListItem {
  id: string // 稳定标识，用于列表 key
  title: string // 中文标题，例如「完整诊断报告（推荐）」
  name: string // 建议保存的文件名，例如 ttdownload-report-2026-...zip
  description: string // 里面有什么（中文，可直接展示）
  sizeBytes: number | null // 预估 / 实际大小，未知为 null
  updatedAt: string | null // 最后生成时间（ISO），未知为 null
  url: string // 直接下载用的地址（以 /api 开头的完整路径，直接 window.open / <a href> 即可）
  recommended: boolean // 是否推荐（优先下载）
  kind: 'zip' | 'json' | 'log' | 'csv' // 文件类型（用于展示 Badge）
}

/** 诊断报告清单（GET /api/system/report/list） */
export interface ReportListResponse {
  generatedAt: string // 本清单生成时间（ISO）
  zipAvailable: boolean // 服务器是否可打包 zip
  zipHint: string | null // zipAvailable=false 时的提示（例如「sudo apt install -y zip」）
  logLevel: LogLevel // 当前落盘日志级别
  debugMode: boolean // 是否开启 Debug 模式
  /** 服务端持久化设置：下载报告成功后是否清空已收集的历史日志 */
  clearLogsAfterReport: boolean
  reports: { name: string; sizeBytes: number; mtime: string }[] // 历史上已生成的报告（最近 5 份）
  items: ReportListItem[]
  tasksSummary: unknown // 统计对象（仅用于展示「N 个失败任务」之类，字段不必强类型）
}

/* ------------------------------ 网络自检 ------------------------------ */

/** 自检单项状态：ok 通过 / fail 失败 / skip 跳过 / running 进行中 */
export type CheckStatus = 'ok' | 'fail' | 'skip' | 'running'

/** 单条出网自检结果（GET /api/webvideo/network） */
export interface NetworkCheck {
  id: string // 'proxy' | 'dns' | 'https-google' | 'https-youtube' | 'https-github' | 'ytdlp-version' | 'ytdlp-youtube-meta' | 'youtube-cdn' | 'aria2-rpc' | 'transmission-rpc'
  label: string // 中文名，例如「YouTube 视频元数据（yt-dlp -J）」
  status: CheckStatus
  latencyMs: number | null // 耗时（毫秒），未执行/失败时可能为 null
  detail: string // 成功信息或失败原因（可能较长，含原始报错）
  hint?: string // 失败时的修复建议（中文）
  group: 'net' | 'ytdlp' | 'local' // 分组：基础网络 / yt-dlp / 本机下载服务
}

/** 网络自检报告（GET /api/webvideo/network?refresh=1） */
export interface NetworkReport {
  checkedAt: string // 本次检测时间（ISO）
  cached: boolean // 是否直接返回服务端 60s 缓存
  overall: 'ok' | 'partial' | 'fail' // 总体结论
  summary: string // 一句话中文结论
  proxy: { env: Record<string, string>; extraArgs: string } // 服务端实际生效的代理配置
  checks: NetworkCheck[]
}

/* ---------------- 「下载原始文件」（临时解密后下载） ---------------- */

export type OriginalJobState = 'decrypting' | 'ready' | 'failed' | 'cancelled'

export interface OriginalJob {
  id: string
  fileId: number
  /** 从 FKY996 标记里读出来的原始文件名 */
  originalName: string
  contentBytes: number
  /** 预期大小（≈密文大小），用来算进度 */
  expectedBytes: number
  state: OriginalJobState
  /** 0-100 */
  progress: number
  error: string | null
  createdAt: string
  readyAt: string | null
}

export interface OriginalStatus {
  enabled: boolean
  unlocked: boolean
  unlockSecondsLeft: number
  unlockTtlSec: number
  /** 6 位密码多久换一次（秒） */
  codeWindowSec: number
  /** 当前这号还剩多少秒 */
  codeValidSec: number
  /** 临时文件最多保留多久（秒） */
  tempMaxAgeSec: number
}
