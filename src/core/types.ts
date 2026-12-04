export type InputValue = string | number
export type Field = { key: string; label: string; type: 'number' | 'text' | 'select'; unit?: string; min?: number; max?: number; step?: number; options?: string[] }
export type Item = { id: string; name: string; group: string; values: Record<string, InputValue>; note: string }
export type Scenario = { name: string; description: string; values: Record<string, InputValue> }
export type Tone = 'good' | 'warn' | 'neutral'
export type Finding = { id: string; title: string; detail: string; value: string; tone: Tone }
export type Metric = { label: string; value: string; detail: string }
export type Mark = { label: string; value: number; limit?: number; group?: string }
export type Plot = { title: string; unit: string; marks: Mark[]; variant: 'bars' | 'line' | 'range' | 'matrix' | 'stack' }
export type Result = { headline: string; summary: string; metrics: Metric[]; findings: Finding[]; plot: Plot }
export type Parameters = Record<string, InputValue>

export type Role = 'operator' | 'reviewer' | 'reader'
export type Snapshot = { id: string; at: string; scenario: string; parameters: Parameters; inputs: string[]; result: Result; jobId?: string }
export type Handoff = { runId: string; at: string; note: string }
export type State = { items: Item[]; runs: Snapshot[]; handoffs: Handoff[]; role: Role }

export type JobPriority = 'normal' | 'urgent'
// queued：等待调度；running：正在某个切片内计算；paused：被急件抢占、检查点已存；
// ready：计算完成、结果已落盘，待收尾出稿；done：已发布为演算快照；cancelled：已取消；failed：计算异常
export type JobStatus = 'queued' | 'running' | 'paused' | 'ready' | 'done' | 'cancelled' | 'failed'
// 检查点使用紧凑元组：cut = [order 下标, 切点秒, 是否贴合静音锚]，标记实体由 job.items/order 还原
export type SerialCut = [orderIndex: number, at: number, anchor: boolean]
export type SerialPlan = { cuts: SerialCut[]; anchors: number; shift: number }
export type CutCheckpoint = { version: 2; order: string[]; index: number; states: Array<[number, SerialPlan]> }
export type QueuedJob = {
  id: string
  seq: number
  priority: JobPriority
  status: JobStatus
  scenario: string
  parameters: Parameters
  // 排队瞬间固化的标记底稿快照，之后编辑记录不影响本任务
  items: Item[]
  inputs: string[]
  total: number
  processed: number
  checkpoint: CutCheckpoint
  result?: Result
  runId?: string
  error?: string
  finalizeError?: string
  cancelRequested?: boolean
  createdAt: string
  enqueuedAt: number
  updatedAt: string
  preemptedAt?: string
}
