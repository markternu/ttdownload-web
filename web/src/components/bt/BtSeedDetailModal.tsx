import { useCallback, useEffect, useRef, useState } from 'react'
import { Pause, Play, RefreshCw, Save } from 'lucide-react'
import { api } from '../../lib/api'
import { formatBytes, formatEta, formatSpeed } from '../../lib/format'
import { Badge, Button, Modal, ProgressBar } from '../ui'
import { useToast } from '../../context/ToastContext'
import type { BtSeedDetail } from '../../types'

/** 状态徽章颜色：错误=红、暂停/校验=黄、下载=蓝、做种=绿、排队=灰 */
function toneOf(detail: BtSeedDetail | null): 'success' | 'warning' | 'danger' | 'neutral' | 'brand' {
  const t = detail?.torrent
  if (!t) return 'neutral'
  if (t.error) return 'danger'
  if (t.status === 0) return 'warning'
  if (t.status === 4) return 'brand'
  if (t.status === 6) return 'success'
  if (t.status === 1 || t.status === 2) return 'warning'
  return 'neutral'
}

/**
 * BT 种子详情弹窗 —— 对齐 transmission web (9091) 的「点进去看详情」：
 *   · 实时状态（Paused / Error: No data found / Downloading / Seeding / 校验中…）
 *   · 进度、速度、剩余、大小、Peers
 *   · 每个文件的大小 / 已下载 / 是否勾选 —— 可取消勾选（不下载这个文件），也可把没勾的重新勾上
 *   · 开始 / 暂停（相当于 9091 上的 Start / Pause）
 */
export type BtDetailSubject = { kind: 'seed' | 'task'; id: number }

export function BtSeedDetailModal({
  subject,
  onClose,
  onChanged,
}: {
  /** 从种子页打开（kind=seed）或从任务页打开（kind=task） */
  subject: BtDetailSubject | null
  onClose: () => void
  onChanged?: () => void
}) {
  const subjectKind = subject?.kind
  const subjectId = subject?.id ?? 0
  const loadDetail = useCallback(async () => {
    if (!subject) throw new Error('缺少对象')
    return subject.kind === 'task' ? api.taskBtDetail(subject.id) : api.btSeedDetail(subject.id)
  }, [subject])
  const toast = useToast()
  const [detail, setDetail] = useState<BtSeedDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [wanted, setWanted] = useState<Set<number>>(new Set())
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [acting, setActing] = useState(false)
  const dirtyRef = useRef(false)

  const load = useCallback(async (silent = false) => {
    if (!subjectKind || !subjectId) return
    if (!silent) setLoading(true)
    try {
      const d = await loadDetail()
      if (!d) return
      setDetail(d)
      setError(null)
      if (!dirtyRef.current) {
        setWanted(new Set((d.torrent?.files ?? []).filter((f) => f.wanted).map((f) => f.index)))
      }
    } catch (e) {
      setError((e as Error).message)
    } finally {
      if (!silent) setLoading(false)
    }
  }, [subjectKind, subjectId, loadDetail])

  useEffect(() => {
    setDetail(null)
    setError(null)
    setDirty(false)
    dirtyRef.current = false
    setWanted(new Set())
    if (!subjectKind || !subjectId) return
    void load()
    const timer = window.setInterval(() => void load(true), 3000)
    return () => window.clearInterval(timer)
  }, [subjectKind, subjectId, load])

  const toggle = (index: number): void => {
    setWanted((current) => {
      const next = new Set(current)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
    dirtyRef.current = true
    setDirty(true)
  }

  const save = async (): Promise<void> => {
    if (!subjectKind || !subjectId) return
    if (!wanted.size) {
      toast.warning('至少要保留一个文件', '全部取消的话 transmission 会报 No data found')
      return
    }
    setSaving(true)
    try {
      const saved =
        subjectKind === 'task'
          ? await api.taskBtSetFiles(subjectId, [...wanted].sort((a, b) => a - b))
          : await api.btSeedSetFiles(subjectId, [...wanted].sort((a, b) => a - b))
      void saved
      dirtyRef.current = false
      setDirty(false)
      toast.success('已更新下载文件', `现在下载 ${wanted.size} 个文件`)
      await load(true)
      onChanged?.()
    } catch (e) {
      toast.error('保存失败', (e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const act = async (action: 'start' | 'stop'): Promise<void> => {
    if (!subjectKind || !subjectId) return
    setActing(true)
    try {
      if (subjectKind === 'task') await api.taskBtAction(subjectId, action)
      else await api.btSeedAction(subjectId, action)
      toast.success(action === 'start' ? '已恢复下载' : '已暂停', 'transmission 里的种子状态已同步')
      await load(true)
      onChanged?.()
    } catch (e) {
      toast.error('操作失败', (e as Error).message)
    } finally {
      setActing(false)
    }
  }

  const torrent = detail?.torrent ?? null
  const files = torrent?.files ?? []
  const percent = torrent ? Math.round(torrent.percentDone * 1000) / 10 : 0

  return (
    <Modal
      open={Boolean(subjectId)}
      title={detail?.title ?? detail?.seed?.name ?? 'BT 详情'}
      description={
        detail ? (
          <span className="flex flex-wrap items-center gap-2">
            {torrent ? (
              <Badge tone={toneOf(detail)}>{torrent.stateText}</Badge>
            ) : (
              <Badge tone="neutral">尚未进入 transmission</Badge>
            )}
            {detail.task ? (
              <span className="text-xs text-slate-400">
                网页任务 #{detail.task.id} · {detail.task.status}
              </span>
            ) : null}
          </span>
        ) : null
      }
      onClose={onClose}
      size="lg"
      footer={
        torrent ? (
          <>
            {torrent.status === 0 ? (
              <Button variant="outline" size="sm" loading={acting} onClick={() => void act('start')} icon={<Play className="h-3.5 w-3.5" />}>
                继续下载
              </Button>
            ) : (
              <Button variant="outline" size="sm" loading={acting} onClick={() => void act('stop')} icon={<Pause className="h-3.5 w-3.5" />}>
                暂停
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              loading={saving}
              disabled={!dirty || !wanted.size}
              onClick={() => void save()}
              icon={<Save className="h-3.5 w-3.5" />}
            >
              应用勾选（{wanted.size}/{files.length}）
            </Button>
          </>
        ) : (
          <Button variant="outline" size="sm" loading={loading} onClick={() => void load()} icon={<RefreshCw className="h-3.5 w-3.5" />}>
            刷新
          </Button>
        )
      }
    >
      {error ? (
        <p className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
          加载失败：{error}
        </p>
      ) : !detail && loading ? (
        <p className="py-6 text-center text-xs text-slate-400">加载中…</p>
      ) : detail ? (
        <div className="space-y-4">
          {torrent ? (
            <>
              {torrent.error ? (
                <p className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
                  transmission 报错：{torrent.errorString || `错误码 ${torrent.error}`}
                </p>
              ) : null}
              <div>
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-600 dark:text-slate-300">下载进度</span>
                  <span className="font-mono tabular-nums text-slate-800 dark:text-slate-100">{percent}%</span>
                </div>
                <ProgressBar value={percent} />
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                <div className="rounded-lg bg-slate-50 p-2 dark:bg-slate-800/40">
                  <div className="text-slate-400">速度</div>
                  <div className="font-medium text-slate-700 dark:text-slate-200">{formatSpeed(torrent.rateDownload)}</div>
                </div>
                <div className="rounded-lg bg-slate-50 p-2 dark:bg-slate-800/40">
                  <div className="text-slate-400">剩余时间</div>
                  <div className="font-medium text-slate-700 dark:text-slate-200">{formatEta(torrent.eta)}</div>
                </div>
                <div className="rounded-lg bg-slate-50 p-2 dark:bg-slate-800/40">
                  <div className="text-slate-400">大小</div>
                  <div className="font-medium text-slate-700 dark:text-slate-200">
                    {formatBytes(torrent.totalSize - torrent.leftUntilDone, '0 B')} / {formatBytes(torrent.totalSize)}
                  </div>
                </div>
                <div className="rounded-lg bg-slate-50 p-2 dark:bg-slate-800/40">
                  <div className="text-slate-400">Peers</div>
                  <div className="font-medium text-slate-700 dark:text-slate-200">{torrent.peersConnected}</div>
                </div>
              </div>
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                    文件（勾选=下载，取消勾选=不下载；至少保留 1 个）
                  </span>
                  <span className="text-[11px] text-slate-400">{dirty ? '有未保存的修改' : '与 transmission 一致'}</span>
                </div>
                <div className="max-h-64 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                  {files.map((f) => (
                    <label
                      key={f.index}
                      className="flex cursor-pointer items-center gap-3 px-3 py-2 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/40"
                    >
                      <input
                        type="checkbox"
                        className="h-4 w-4 shrink-0 rounded border-slate-300 text-brand-600"
                        checked={wanted.has(f.index)}
                        onChange={() => toggle(f.index)}
                      />
                      <span className="min-w-0 flex-1 truncate text-slate-700 dark:text-slate-200" title={f.name}>
                        {f.name}
                      </span>
                      <span className="shrink-0 text-[11px] tabular-nums text-slate-400">
                        {formatBytes(f.bytesCompleted, '0 B')} / {formatBytes(f.length)}
                      </span>
                      {f.wanted ? <Badge tone="brand">已勾选</Badge> : <Badge tone="neutral">不下载</Badge>}
                    </label>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-500 dark:bg-slate-800/40 dark:text-slate-400">
              这个种子还没有在 transmission 里（等待入队/排队中）。入队并开始下载后，这里会显示实时状态和文件勾选。
            </p>
          )}
        </div>
      ) : null}
    </Modal>
  )
}
