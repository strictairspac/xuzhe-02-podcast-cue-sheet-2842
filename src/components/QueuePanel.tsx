import { rowTime } from '../core/workspace'
import type { JobStatus, QueuedJob, Tone } from '../core/types'
import { Button, StatusPill } from '../library'
import { queue, useQueue } from '../store'

const STATUS_LABEL: Record<JobStatus, string> = {
  queued: '排队中',
  running: '计算中',
  paused: '已让位 · 待续算',
  ready: '已算完 · 待收尾',
  done: '已出稿',
  cancelled: '已取消',
  failed: '计算失败',
}

const STATUS_TONE: Record<JobStatus, Tone> = {
  queued: 'neutral',
  running: 'good',
  paused: 'warn',
  ready: 'warn',
  done: 'good',
  cancelled: 'neutral',
  failed: 'warn',
}

function ProgressBar({ job }: { job: QueuedJob }) {
  const total = Math.max(job.total, 1)
  const percent = job.status === 'done' ? 100 : Math.min(100, Math.round((job.processed / total) * 100))
  return <div className="job-progress" role="progressbar" aria-label="任务计算进度"
    aria-valuemin={0} aria-valuemax={job.total} aria-valuenow={job.processed} data-testid="job-progress">
    <span className="job-progress-fill" style={{ width: percent + '%' }} />
  </div>
}

function JobCard({ job, selected, onView }: { job: QueuedJob; selected: boolean; onView: (id: string) => void }) {
  const cancelling = job.cancelRequested && job.status === 'running'
  const tone = STATUS_TONE[job.status]
  const params = job.parameters
  const active = job.status === 'queued' || job.status === 'running' || job.status === 'paused' || job.status === 'ready'
  return <li className={'job-card' + (selected ? ' is-selected' : '')} data-testid="job-card" data-job-id={job.id} data-status={job.status}>
    <div className="job-body">
      <div className="job-title-row">
        <strong>{job.scenario}</strong>
        <StatusPill tone={job.priority === 'urgent' ? 'warn' : 'neutral'}>{job.priority === 'urgent' ? '急件插队' : '普通排队'}</StatusPill>
        <StatusPill tone={tone}>{cancelling ? '取消中…' : STATUS_LABEL[job.status]}</StatusPill>
      </div>
      <p className="job-meta">{job.items.length} 条标记快照 · 总长 {params.duration}s · 最短 {params.minimum}s · 容差 ±{params.tolerance}s · 排队于 {rowTime(job.createdAt)}</p>
      <ProgressBar job={job} />
      <small className="job-progress-text">{job.processed} / {job.total} 处标记已演算{job.status === 'paused' ? '（检查点已保存，急件出稿后从这里续算）' : ''}</small>
      {job.finalizeError && <p className="feedback" role="alert">收尾未完成：{job.finalizeError} 可点“重试收尾”，不会重新计算。</p>}
      {job.error && <p className="feedback" role="alert">{job.error}</p>}
      {job.status === 'cancelled' && <small className="job-note">任务已取消：即使剩余计算晚些完成，也不会生成章节稿。</small>}
      {job.status === 'done' && job.runId && <small className="job-note">章节稿已写入演算历史，可在发布单签发导出。</small>}
    </div>
    <div className="job-actions">
      {active && <Button className="small-button" onClick={() => queue.cancel(job.id)} aria-label={'取消任务 ' + job.scenario} data-testid="cancel-job">取消任务</Button>}
      {job.status === 'ready' && <Button primary className="small-button" onClick={() => queue.retryFinalize(job.id)} aria-label={'重试收尾 ' + job.scenario} data-testid="retry-finalize">重试收尾</Button>}
      {job.status === 'done' && <Button className="small-button" onClick={() => onView(job.id)} aria-label={'查看章节稿 ' + job.scenario} data-testid="view-job">查看章节稿</Button>}
    </div>
  </li>
}

export default function QueuePanel({ selectedId, onView }: { selectedId: string; onView: (id: string) => void }) {
  const { jobs, storageError } = useQueue()
  const terminalCount = jobs.filter(job => job.status === 'done' || job.status === 'cancelled' || job.status === 'failed').length
  return <section className="panel queue-panel" aria-labelledby="queue-heading" data-testid="job-queue">
    <div className="queue-head">
      <div><h2 id="queue-heading">计算队列</h2>
        <p className="queue-hint">提交时固化标记与参数快照；排队和开算后都能照常修改底稿，任务仍按排队时的内容计算。急件可插队，在算的长节目到切点边界让位，急件出稿后从已存检查点续算；关页重开自动恢复，已存进度不重算。</p>
      </div>
      {terminalCount > 0 && <Button className="small-button" onClick={() => queue.clearTerminal()}>清除已结束</Button>}
    </div>
    {storageError && <p className="feedback" role="alert">{storageError}</p>}
    {jobs.length === 0
      ? <div className="empty">队列为空。在上方选择方案、参数和输入记录后，点“生成切点方案”排队；急件可用“急件插队”优先计算。</div>
      : <ol className="job-list">{jobs.map(job => <JobCard key={job.id} job={job} selected={job.id === selectedId} onView={onView} />)}</ol>}
  </section>
}
