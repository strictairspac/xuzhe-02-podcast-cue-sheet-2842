import { useState } from 'react'
import { Link } from 'react-router-dom'
import { meta } from '../core/workspace'
import { controls, scenarios } from '../domain/controls'
import { useWorkspace, useQueue, queue } from '../store'
import type { JobPriority, QueuedJob } from '../core/types'
import { Button } from '../library'
import FieldInput from '../components/FieldInput'
import ResultPanel from '../components/ResultPanel'
import ScenarioPicker from '../components/ScenarioPicker'
import SectionHead from '../components/SectionHead'
import QueuePanel from '../components/QueuePanel'

function JobProgressCard({ job }: { job: QueuedJob }) {
  const total = Math.max(job.total, 1)
  const percent = Math.min(100, Math.round((job.processed / total) * 100))
  return <section className="panel job-preview" data-testid="job-preview">
    <h2>{job.scenario} · {job.status === 'paused' ? '已让位待续算' : job.status === 'ready' ? '收尾中' : '排队计算中'}</h2>
    <p>任务按排队时固化的标记与参数演算，当前底稿的修改不会影响它。可以先去切点底稿继续编辑，队列会在后台逐切点推进。</p>
    <div className="job-progress" role="progressbar" aria-label="任务计算进度" aria-valuemin={0} aria-valuemax={job.total} aria-valuenow={job.processed}>
      <span className="job-progress-fill" style={{ width: percent + '%' }} />
    </div>
    <p className="job-preview-count">{job.processed} / {job.total} 处标记 · {percent}%</p>
  </section>
}

function JobStoppedCard({ job }: { job: QueuedJob }) {
  return <section className="panel job-preview" data-testid="job-stopped">
    <h2>{job.scenario} · {job.status === 'cancelled' ? '任务已取消' : '计算失败'}</h2>
    <p>{job.status === 'cancelled'
      ? '该任务已取消，不会生成或发布章节稿；即使后台计算晚些完成，结果也不会写入演算历史。'
      : (job.error || '任务在计算过程中出错，可重新排队。')}</p>
    <p>已保存的排队记录仍在下方队列中，可清除后重新提交。</p>
  </section>
}

export default function Workbench() {
  const { items, role, runs } = useWorkspace()
  const { jobs } = useQueue()
  const [scenarioIndex, setScenario] = useState(0)
  const [values, setValues] = useState({ ...scenarios[0].values })
  const [excluded, setExcluded] = useState<string[]>([])
  const [priority, setPriority] = useState<JobPriority>('normal')
  const [error, setError] = useState('')
  const [viewJobId, setViewJobId] = useState('')
  const run = runs[0]
  const viewedJob = jobs.find(job => job.id === viewJobId)

  function choose(index: number) {
    setScenario(index)
    setValues({ ...scenarios[index].values })
    setError('')
  }
  function toggle(id: string) {
    setExcluded(excluded.includes(id) ? excluded.filter(value => value !== id) : [...excluded, id])
  }
  function enqueue(nextPriority: JobPriority) {
    if (role === 'reader') {
      setError('访客仅可查看已有结论。')
      return
    }
    const selected = items.filter(item => !excluded.includes(item.id))
    const result = queue.enqueue({
      parameters: values,
      scenario: scenarios[scenarioIndex].name,
      items: selected,
      priority: nextPriority,
    })
    if ('error' in result) {
      setError(result.error)
      return
    }
    setError('')
    setPriority(nextPriority)
    setViewJobId(result.job.id)
  }

  const previewResult = viewedJob?.result ?? run?.result
  return <main>
    <SectionHead title={meta.modules[2]} hint="选择方案与输入记录，把长节目排入队列后台演算；排队后仍可照常改底稿。" />
    <div className="work-grid">
      <form className="panel" noValidate onSubmit={event => {
        event.preventDefault()
        enqueue(priority)
      }}>
        <h2>演算方案</h2><ScenarioPicker active={scenarioIndex} onChoose={choose} />
        <div className="form-grid compact">
          {controls.map(field => <FieldInput key={field.key} field={field} value={values[field.key] ?? ''}
            onValue={value => setValues({ ...values, [field.key]: value })} />)}
        </div>
        <fieldset className="checklist"><legend>输入记录（排队时固化）</legend>
          {items.map(item => <label key={item.id}><input type="checkbox" checked={!excluded.includes(item.id)} onChange={() => toggle(item.id)} />{item.name}</label>)}
        </fieldset>
        <fieldset className="priority-field"><legend>排队方式</legend>
          <label className={'priority-option' + (priority === 'normal' ? ' active' : '')}>
            <input type="radio" name="job-priority" value="normal" checked={priority === 'normal'} onChange={() => setPriority('normal')} />
            <span><strong>普通排队</strong><small>按提交顺序计算；急件到来时，在算的长节目会让位并保存进度。</small></span>
          </label>
          <label className={'priority-option urgent' + (priority === 'urgent' ? ' active' : '')}>
            <input type="radio" name="job-priority" value="urgent" checked={priority === 'urgent'} onChange={() => setPriority('urgent')} />
            <span><strong>急件插队</strong><small>优先开算；长节目存好检查点后暂停，急件出稿再从已存进度续算。</small></span>
          </label>
        </fieldset>
        <div className="actions">
          <Button primary type="submit" disabled={role === 'reader'}>{priority === 'urgent' ? '加急生成切点方案' : meta.action}</Button>
          <Button type="button" className="urgent-enqueue" disabled={role === 'reader'} onClick={() => enqueue('urgent')}>急件插队</Button>
          {run && <Link className="app-link" to="/handoff">转到{meta.modules[3]}</Link>}
        </div>
        {error && <p className="feedback" role="alert">{error}</p>}
      </form>
      {viewedJob && (viewedJob.status === 'cancelled' || viewedJob.status === 'failed')
        ? <JobStoppedCard job={viewedJob} />
        : viewedJob && !viewedJob.result
          ? <JobProgressCard job={viewedJob} />
          : previewResult
            ? <ResultPanel result={previewResult} />
            : <section className="panel"><h2>等待演算</h2><p>{meta.method}</p><p>提交后任务进入下方计算队列，进度会自动保存；关闭页面再回来也能续算。</p></section>}
    </div>
    <QueuePanel selectedId={viewJobId} onView={setViewJobId} />
  </main>
}
