import { controls } from '../domain/controls'
import { activeItems, advancePlanMap, buildResult, emptyPlan } from '../domain/analysis'
import type { Plan, PlanMap } from '../domain/analysis'
import { validateFields } from './validation'
import { localStorageQueueStorage } from './queue-storage'
import type { QueueStorage } from './queue-storage'
import type { CutCheckpoint, Item, JobPriority, Parameters, QueuedJob, Result, Snapshot, SerialPlan } from './types'

export type Scheduler = (run: () => void) => void

// 收尾出稿的端口：应用侧接入工作区状态（按 jobId 幂等），测试侧用内存假实现。
export type JobPublisher = {
  publish(run: Snapshot): string
  findRun(jobId: string): Snapshot | undefined
}

export type QueueEngineOptions = {
  storage?: QueueStorage
  schedule?: Scheduler
  publisher?: JobPublisher
  // 每个调度切片最多推进的标记数 / 最长计算毫秒，到边界即让出主线程。
  sliceSteps?: number
  sliceMs?: number
  nowMs?: () => number
  nowIso?: () => string
  onChunk?: (jobId: string, orderIndex: number) => void
}

export type QueueSnapshot = { jobs: QueuedJob[]; storageError: string }
export type EnqueueInput = { scenario: string; parameters: Parameters; items: Item[]; priority: JobPriority }
export type EnqueueResult = { job: QueuedJob } | { error: string }

const PRIORITY_RANK: Record<JobPriority, number> = { urgent: 0, normal: 1 }

function newJobId(): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  if (uuid) return uuid
  return 'job-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

function serializePlan(plan: Plan, orderIndexById: Map<string, number>): SerialPlan {
  return {
    anchors: plan.anchors,
    shift: plan.shift,
    cuts: plan.cuts.map(cut => [orderIndexById.get(cut.item.id) ?? -1, cut.at, cut.anchor] as const),
  }
}

function makeCheckpoint(order: string[], index: number, states: PlanMap): CutCheckpoint {
  const orderIndexById = new Map(order.map((id, orderIndex) => [id, orderIndex]))
  return {
    version: 2,
    order,
    index,
    states: [...states.entries()].map(([last, plan]) => [last, serializePlan(plan, orderIndexById)]),
  }
}

function restoreStates(checkpoint: CutCheckpoint, itemsById: Map<string, Item>): PlanMap {
  const states: PlanMap = new Map()
  for (const [last, serial] of checkpoint.states) {
    states.set(last, {
      anchors: serial.anchors,
      shift: serial.shift,
      cuts: serial.cuts.map(([orderIndex, at, anchor]) => {
        const itemId = checkpoint.order[orderIndex]
        const item = (itemId ? itemsById.get(itemId) : undefined)
          ?? { id: itemId ?? 'unknown', name: itemId ?? '未知标记', group: '', values: { at }, note: '' }
        return { item, at, anchor }
      }),
    })
  }
  return states
}

export class QueueEngine {
  private jobs: QueuedJob[] = []
  private runtime = new Map<string, PlanMap>()
  private listeners = new Set<() => void>()
  private scheduled = false
  private sequence = 0
  private storageError = ''
  private readonly storage: QueueStorage
  private readonly schedule: Scheduler
  private readonly publisher: JobPublisher
  private readonly sliceSteps: number
  private readonly sliceMs: number
  private readonly nowMs: () => number
  private readonly nowIso: () => string
  private readonly onChunk?: QueueEngineOptions['onChunk']

  constructor(options: QueueEngineOptions = {}) {
    this.storage = options.storage ?? localStorageQueueStorage
    this.schedule = options.schedule ?? ((run) => { setTimeout(run, 0) })
    this.publisher = options.publisher ?? {
      publish: () => '',
      findRun: () => undefined,
    }
    this.sliceSteps = options.sliceSteps ?? 24
    this.sliceMs = options.sliceMs ?? 16
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.nowIso = options.nowIso ?? (() => new Date().toISOString())
    this.onChunk = options.onChunk

    const restored = this.storage.load()
    if (Array.isArray(restored)) {
      for (const job of restored) {
        this.jobs.push(job)
        this.sequence = Math.max(this.sequence, typeof job.seq === 'number' ? job.seq : 0)
        this.recover(job)
      }
    }
    if (this.jobs.some(job => job.status === 'queued' || job.status === 'paused' || job.status === 'running' || job.status === 'ready')) {
      this.kick()
    }
  }

  subscribe(refresh: () => void): () => void {
    this.listeners.add(refresh)
    return () => { this.listeners.delete(refresh) }
  }

  snapshot(): QueueSnapshot {
    return { storageError: this.storageError, jobs: this.jobs.map(job => ({ ...job })) }
  }

  getJob(id: string): QueuedJob | undefined {
    return this.jobs.find(job => job.id === id)
  }

  // 排队：校验并深拷贝排队瞬间的标记与参数；此后底稿如何修改都与本任务无关。
  enqueue(input: EnqueueInput): EnqueueResult {
    if (!input.items.length) return { error: '请至少选择一条记录。' }
    const error = validateFields(controls, input.parameters)
    if (error) return { error }
    const items = input.items.map(item => ({ ...item, values: { ...item.values } }))
    const order = activeItems(items).map(item => item.id)
    const initial = new Map<number, Plan>([[0, emptyPlan()]])
    const job: QueuedJob = {
      id: newJobId(),
      seq: (this.sequence += 1),
      priority: input.priority,
      status: 'queued',
      scenario: input.scenario,
      parameters: { ...input.parameters },
      items,
      inputs: items.map(item => item.name + ' · ' + item.id),
      total: order.length,
      processed: 0,
      checkpoint: makeCheckpoint(order, 0, initial),
      createdAt: this.nowIso(),
      enqueuedAt: this.nowMs(),
      updatedAt: this.nowIso(),
    }
    this.jobs.push(job)
    this.runtime.set(job.id, initial)
    this.persist()
    this.notify()
    this.kick()
    return { job }
  }

  // 取消：排队/让位/待收尾的任务立即终态；计算中的任务在切点边界停止，
  // 即使最后一个切片恰好算完，完成与收尾路径仍会复查取消标记，绝不出稿。
  cancel(id: string): void {
    const job = this.jobs.find(item => item.id === id)
    if (!job || job.status === 'done' || job.status === 'cancelled') return
    job.cancelRequested = true
    job.updatedAt = this.nowIso()
    if (job.status === 'queued' || job.status === 'paused' || job.status === 'ready') {
      job.status = 'cancelled'
    }
    this.persist()
    this.notify()
    this.kick()
  }

  // 重试收尾：只把已算好的结果发布为章节稿，不重新计算；已发布则幂等返回。
  retryFinalize(id: string): void {
    const job = this.jobs.find(item => item.id === id)
    if (!job || job.status !== 'ready') return
    job.finalizeError = ''
    this.finalize(job)
    this.notify()
  }

  clearTerminal(): void {
    const terminal = new Set(['done', 'cancelled', 'failed'])
    const next = this.jobs.filter(job => !terminal.has(job.status))
    if (next.length === this.jobs.length) return
    this.jobs = next
    for (const id of [...this.runtime.keys()]) {
      if (!this.jobs.some(job => job.id === id)) this.runtime.delete(id)
    }
    this.persist()
    this.notify()
  }

  // 测试/调试驱动：执行一个已调度的切片回调由外部调度器完成；生产环境用定时器自动驱动。
  private kick(): void {
    if (this.scheduled) return
    this.scheduled = true
    this.schedule(() => {
      this.scheduled = false
      this.step()
    })
  }

  private notify(): void {
    for (const refresh of this.listeners) refresh()
  }

  private persist(): void {
    this.storageError = this.storage.save(this.jobs)
  }

  private itemsById(job: QueuedJob): Map<string, Item> {
    return new Map(job.items.map(item => [item.id, item]))
  }

  // 启动恢复：running 是关页瞬间的在算状态，检查点已含最近落盘的切点进度，转回排队续算；
  // ready 是算完未收尾，直接幂等补收尾。
  private recover(job: QueuedJob): void {
    if (!job.checkpoint || !Array.isArray(job.checkpoint.order)) {
      job.status = 'failed'
      job.error = '队列进度无法识别，请取消后重新排队。'
      return
    }
    if (job.status === 'running') job.status = 'queued'
    if (job.status === 'queued' || job.status === 'paused') {
      this.runtime.set(job.id, restoreStates(job.checkpoint, this.itemsById(job)))
    }
    if (job.status === 'ready') this.finalize(job)
  }

  // 选择本切片要算的任务：在算的普通任务遇到等待中的急件时，于边界让位并存检查点。
  private selectJob(): QueuedJob | undefined {
    const running = this.jobs.find(job => job.status === 'running')
    if (running) {
      if (running.cancelRequested) return running
      const urgentWaiting = this.jobs.some(job => job.status === 'queued' && job.priority === 'urgent')
      if (running.priority === 'normal' && urgentWaiting) {
        running.status = 'paused'
        running.preemptedAt = this.nowIso()
        running.updatedAt = this.nowIso()
        this.persist()
        this.notify()
      } else {
        return running
      }
    }
    const eligible = this.jobs
      .filter(job => job.status === 'queued' || job.status === 'paused')
      .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
        || (a.seq ?? a.enqueuedAt) - (b.seq ?? b.enqueuedAt)
        || a.id.localeCompare(b.id))
    const next = eligible[0]
    if (next) {
      next.status = 'running'
      next.updatedAt = this.nowIso()
      this.persist()
    }
    return next
  }

  private step(): void {
    const job = this.selectJob()
    if (!job) {
      this.notify()
      return
    }
    this.runSlice(job)
    this.notify()
    this.kick()
  }

  // 一个调度切片：推进若干标记，每个标记都是一个可恢复的检查点边界。
  private runSlice(job: QueuedJob): void {
    if (job.cancelRequested) {
      this.terminateCancelled(job)
      return
    }
    let checkpoint = job.checkpoint
    let states = this.runtime.get(job.id) ?? restoreStates(checkpoint, this.itemsById(job))
    const started = this.nowMs()
    let steps = 0
    while (checkpoint.index < checkpoint.order.length) {
      if (job.cancelRequested) break
      const item = job.items.find(candidate => candidate.id === checkpoint.order[checkpoint.index])
      if (!item) {
        job.status = 'failed'
        job.error = '检查点引用的标记已不在排队快照中。'
        this.persist()
        return
      }
      states = advancePlanMap(states, item, job.parameters)
      const nextIndex = checkpoint.index + 1
      checkpoint = makeCheckpoint(checkpoint.order, nextIndex, states)
      job.checkpoint = checkpoint
      job.processed = nextIndex
      this.runtime.set(job.id, states)
      this.onChunk?.(job.id, checkpoint.index - 1)
      steps += 1
      if (steps >= this.sliceSteps || this.nowMs() - started >= this.sliceMs) break
    }
    this.persist()
    if (job.cancelRequested) {
      this.terminateCancelled(job)
      return
    }
    if (checkpoint.index >= checkpoint.order.length) this.completeJob(job)
  }

  private terminateCancelled(job: QueuedJob): void {
    job.status = 'cancelled'
    job.updatedAt = this.nowIso()
    this.persist()
  }

  private completeJob(job: QueuedJob): void {
    const states = this.runtime.get(job.id) ?? restoreStates(job.checkpoint, this.itemsById(job))
    const byId = this.itemsById(job)
    const active = job.checkpoint.order.map(id => byId.get(id)).filter((item): item is Item => Boolean(item))
    const result: Result = buildResult(states, active, job.parameters)
    job.result = result
    job.updatedAt = this.nowIso()
    // 算完的瞬间才收到取消（或取消标志已在）：保留计算结果仅供排查，但不发布稿件。
    if (job.cancelRequested) {
      this.terminateCancelled(job)
      return
    }
    job.status = 'ready'
    job.finalizeError = ''
    this.persist()
    this.finalize(job)
  }

  // 收尾出稿：jobId 是幂等键，跨存储键的中断恢复也不会重复生成章节稿。
  private finalize(job: QueuedJob): void {
    if (job.cancelRequested || job.status === 'cancelled') {
      this.terminateCancelled(job)
      return
    }
    const existing = this.publisher.findRun(job.id)
    if (existing) {
      job.runId = existing.id
      job.status = 'done'
      job.finalizeError = ''
      job.updatedAt = this.nowIso()
      this.persist()
      return
    }
    if (!job.result) {
      job.status = 'failed'
      job.error = '计算结果缺失，无法收尾出稿。'
      this.persist()
      return
    }
    const run: Snapshot = {
      id: newJobId(),
      at: this.nowIso(),
      scenario: job.scenario,
      parameters: { ...job.parameters },
      inputs: [...job.inputs],
      result: job.result,
      jobId: job.id,
    }
    const error = this.publisher.publish(run)
    if (error) {
      // 工作区写入失败：结果与检查点都已保存，界面可“重试收尾”，且不会重算。
      job.status = 'ready'
      job.finalizeError = error
      job.updatedAt = this.nowIso()
      this.persist()
      return
    }
    job.runId = run.id
    job.status = 'done'
    job.finalizeError = ''
    job.updatedAt = this.nowIso()
    this.persist()
  }
}

export function createQueueEngine(options: QueueEngineOptions = {}): QueueEngine {
  return new QueueEngine(options)
}
