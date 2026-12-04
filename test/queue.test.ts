/* 队列引擎行为验证：不依赖浏览器，用手动调度器逐切点驱动。
 * 运行：npm test（esbuild 打包后用 Node 执行）。 */
import { createQueueEngine } from '../src/core/queue-engine'
import type { JobPublisher, QueueEngine } from '../src/core/queue-engine'
import { memoryQueueStorage } from '../src/core/queue-storage'
import { evaluate } from '../src/domain/analysis'
import { scenarios } from '../src/domain/controls'
import { seedRecords } from '../src/domain/records'
import type { Item, QueuedJob, Snapshot } from '../src/core/types'

let passed = 0
let failed = 0
function assert(condition: boolean, message: string) {
  if (condition) { passed += 1; console.log('  ✓ ' + message) }
  else { failed += 1; console.error('  ✗ ' + message) }
}
function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  assert(a === e, message + (a === e ? '' : `\n    expected: ${String(e).slice(0, 400)}\n    actual:   ${String(a).slice(0, 400)}`))
}

type Harness = {
  engine: QueueEngine
  storage: ReturnType<typeof memoryQueueStorage>
  runs: Snapshot[]
  pending: Array<() => void>
  chunkLog: Array<{ job: string; index: number }>
  tick: () => void
  drain: (max?: number) => void
}

function makeHarness(options: { storage?: ReturnType<typeof memoryQueueStorage>; publisher?: JobPublisher } = {}): Harness {
  const pending: Array<() => void> = []
  const storage = options.storage ?? memoryQueueStorage()
  const runs: Snapshot[] = []
  const chunkLog: Array<{ job: string; index: number }> = []
  const publisher: JobPublisher = options.publisher ?? {
    publish(run) { runs.push(run); return '' },
    findRun(jobId) { return runs.find(run => run.jobId === jobId) },
  }
  const engine = createQueueEngine({
    storage,
    publisher,
    schedule: cb => pending.push(cb),
    sliceSteps: 1,
    sliceMs: 1_000_000,
    onChunk: (jobId, index) => chunkLog.push({ job: jobId, index }),
  })
  return {
    engine, storage, runs, pending, chunkLog,
    tick() { const cb = pending.shift(); if (cb) cb() },
    drain(max = 100000) { let n = 0; while (pending.length > 0 && n < max) { pending.shift()!(); n += 1 } },
  }
}

const LONG_PARAMS = { duration: 1200, minimum: 15, tolerance: 5 }
const URGENT_PARAMS = { duration: 600, minimum: 20, tolerance: 5 }

function longItems(count = 40): Item[] {
  return Array.from({ length: count }, (_, i) => ({
    id: 'L' + String(i).padStart(3, '0'),
    name: '长节目标记 ' + i,
    group: '长访谈',
    values: { at: 20 + i * 20, silence: 20 + i * 20 + 2, include: '采用' },
    note: '',
  }))
}
function urgentItems(): Item[] {
  return [
    { id: 'U01', name: '急件开场', group: '急件', values: { at: 100, silence: 100, include: '采用' }, note: '' },
    { id: 'U02', name: '急件中段', group: '急件', values: { at: 220, silence: 224, include: '采用' }, note: '' },
    { id: 'U03', name: '急件收尾', group: '急件', values: { at: 360, silence: 360, include: '采用' }, note: '' },
  ]
}
function oneMarker(id: string, at: number): Item[] {
  return [{ id, name: id + ' 标记', group: 'g', values: { at, silence: at, include: '采用' }, note: '' }]
}

function jobIdOf(result: { job?: QueuedJob; error?: string }): string {
  if ('job' in result && result.job) return result.job.id
  throw new Error('enqueue failed: ' + JSON.stringify(result))
}

// ── 1. 算法重构与原 evaluate 完全同语义 ──────────────────────────────
console.log('\n[1] 逐切点引擎与同步算法结果一致')
for (const scenario of scenarios) {
  const h = makeHarness()
  const enq = h.engine.enqueue({ scenario: scenario.name, parameters: { ...scenario.values }, items: seedRecords, priority: 'normal' })
  const id = jobIdOf(enq)
  h.drain()
  const expected = evaluate(seedRecords, scenario.values)
  eq(h.runs.length, 1, scenario.name + ' 出稿一份')
  eq(h.runs[0]!.result, expected, scenario.name + ' 结果与 evaluate 深相等')
  eq(h.engine.getJob(id)?.status, 'done', scenario.name + ' 任务 done')
}
{
  // 确定性伪随机大样本 + 部分保留原稿
  let seed = 20261204
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  const big: Item[] = Array.from({ length: 80 }, (_, i) => ({
    id: 'B' + i, name: '随机标记 ' + i, group: 'g',
    values: { at: 10 + i * 12 + Math.floor(rand() * 4), silence: 10 + i * 12 + Math.floor(rand() * 10), include: rand() > 0.15 ? '采用' : '保留原稿' },
    note: '',
  }))
  const params = { duration: 1400, minimum: 18, tolerance: 6 }
  const h = makeHarness()
  h.engine.enqueue({ scenario: '随机长节目', parameters: params, items: big, priority: 'normal' })
  h.drain()
  eq(h.runs[0]!.result, evaluate(big, params), '80 条随机标记结果一致')
}
{
  const h = makeHarness()
  const params = { duration: 10, minimum: 45, tolerance: 5 }
  h.engine.enqueue({ scenario: '超短总长', parameters: params, items: seedRecords, priority: 'normal' })
  h.drain()
  eq(h.runs[0]!.result, evaluate(seedRecords, params), '总长不足分支结果一致')
  eq(h.runs[0]!.result.headline, '总时长不足以生成章节', '返回业务兜底结论')
}

// ── 2. 排队时快照：之后改底稿/改参数不影响任务 ───────────────────────
console.log('\n[2] 任务按排队时的标记与参数计算')
{
  const source = longItems(20)
  const pristine = structuredClone(source)
  const params = { ...LONG_PARAMS }
  const pristineParams = { ...params }
  const h = makeHarness()
  const id = jobIdOf(h.engine.enqueue({ scenario: '快照节目', parameters: params, items: source, priority: 'normal' }))
  source[0]!.values.at = 9999
  source.push({ id: 'NEW', name: '排队后新增', group: 'g', values: { at: 5, silence: 5, include: '采用' }, note: '' })
  params.duration = 1
  h.drain()
  eq(h.runs[0]!.result, evaluate(pristine, pristineParams), '排队后修改标记与参数，任务结果仍是排队快照')
  eq(h.engine.getJob(id)!.items.length, 20, '任务内固化 20 条标记（不含后加的）')
}
{
  const h = makeHarness()
  assert('error' in h.engine.enqueue({ scenario: '空', parameters: LONG_PARAMS, items: [], priority: 'normal' }), '空记录拒绝入队')
  assert('error' in h.engine.enqueue({ scenario: '坏参数', parameters: { duration: 0, minimum: 15, tolerance: 5 }, items: oneMarker('X', 100), priority: 'normal' }), '非法参数拒绝入队')
  eq(h.runs.length, 0, '校验失败不产生稿件')
}

// ── 3. 普通 FIFO、急件插队、长任务让位、急件出稿后续算 ───────────────
console.log('\n[3] 优先级调度与抢占续算（同一运行期）')
{
  const h = makeHarness()
  const long = jobIdOf(h.engine.enqueue({ scenario: '长节目', parameters: LONG_PARAMS, items: longItems(40), priority: 'normal' }))
  h.tick()
  eq(h.engine.getJob(long)!.processed, 1, '长任务推进第 1 个切点')
  eq(h.storage.saved().find(j => j.id === long)!.checkpoint.index, 1, '每个切点后检查点落盘')

  const urgent = jobIdOf(h.engine.enqueue({ scenario: '急件', parameters: URGENT_PARAMS, items: urgentItems(), priority: 'urgent' }))
  h.tick() // 下一切片边界：发现急件 → 长任务让位，急件推进第 1 个切点
  eq(h.engine.getJob(long)!.status, 'paused', '正在算的长节目让位（paused）')
  eq(h.engine.getJob(urgent)!.status, 'running', '急件开始计算')
  eq(h.engine.getJob(urgent)!.processed, 1, '急件已推进 1 个切点')

  h.drain()
  eq(h.runs.map(r => r.jobId), [urgent, long], '出稿顺序：急件先出稿，长节目续算后出稿')
  eq(h.engine.getJob(urgent)!.status, 'done', '急件 done')
  eq(h.engine.getJob(long)!.status, 'done', '长任务 done')
  eq(h.runs[0]!.result, evaluate(urgentItems(), URGENT_PARAMS), '急件稿件正确')
  eq(h.runs[1]!.result, evaluate(longItems(40), LONG_PARAMS), '长节目续算结果与全量算法一致')

  const seq = h.chunkLog.map(c => c.job === long ? 'L' + c.index : 'U' + c.index)
  eq(seq, [
    'L0', 'U0', 'U1', 'U2',
    ...Array.from({ length: 39 }, (_, i) => 'L' + (i + 1)),
  ], '推进序列：长任务算完首切点→急件全程→长任务从 index=1 续算，无重复')
}

// ── 4. 关页中断：从存储检查点恢复，已存部分不重算 ────────────────────
console.log('\n[4] 刷新/关页后从已保存进度恢复')
{
  const storage = memoryQueueStorage()
  const h1 = makeHarness({ storage })
  const long = jobIdOf(h1.engine.enqueue({ scenario: '长节目', parameters: LONG_PARAMS, items: longItems(40), priority: 'normal' }))
  for (let i = 0; i < 5; i += 1) h1.tick()
  eq(h1.chunkLog.filter(c => c.job === long).map(c => c.index), [0, 1, 2, 3, 4], '中断前已算 5 个切点')

  // 模拟关闭页面后重新打开：用同一份存储新建引擎
  const h2 = makeHarness({ storage })
  eq(h2.engine.getJob(long)!.status, 'queued', '恢复时 running 状态转回 queued')
  h2.drain()
  eq(h2.chunkLog.filter(c => c.job === long).map(c => c.index), Array.from({ length: 35 }, (_, i) => i + 5), '恢复后只算 index 5..39，已存 5 个切点不重算')
  eq(h2.runs.map(r => r.jobId), [long], '恢复后长任务只出稿一次')
  eq(h2.runs[0]!.result, evaluate(longItems(40), LONG_PARAMS), '恢复续算结果正确')
  eq(h2.engine.getJob(long)!.status, 'done', '恢复任务最终 done')
}
{
  // 中断瞬间：长任务已让位(paused, 已到 index 3)，急件在算(index 1)
  const storage = memoryQueueStorage()
  const h1 = makeHarness({ storage })
  const long = jobIdOf(h1.engine.enqueue({ scenario: '长节目', parameters: LONG_PARAMS, items: longItems(40), priority: 'normal' }))
  for (let i = 0; i < 3; i += 1) h1.tick()
  const urgent = jobIdOf(h1.engine.enqueue({ scenario: '急件', parameters: URGENT_PARAMS, items: urgentItems(), priority: 'urgent' }))
  h1.tick() // 抢占发生，急件算 U0
  eq(h1.engine.getJob(long)!.status, 'paused', '长任务已让位')
  eq(storage.saved().find(j => j.id === long)!.checkpoint.index, 3, '长任务检查点停在 index 3')

  const h2 = makeHarness({ storage })
  h2.drain()
  eq(h2.runs.map(r => r.jobId), [urgent, long], '重开后仍先急件、后长节目')
  eq(h2.chunkLog.filter(c => c.job === urgent).map(c => c.index), [1, 2], '急件从已存 index 1 续算（U0 不重算）')
  eq(h2.chunkLog.filter(c => c.job === long).map(c => c.index), Array.from({ length: 37 }, (_, i) => i + 3), '长任务从 index 3 续算（前 3 个不重算）')
  eq(h2.runs[1]!.result, evaluate(longItems(40), LONG_PARAMS), '让位-恢复全链路结果正确')
}

// ── 5. 取消：任何阶段取消都不出稿，晚算完也不发布 ───────────────────
console.log('\n[5] 取消任务的终态保证')
{
  const h = makeHarness()
  const id = jobIdOf(h.engine.enqueue({ scenario: '排队即取消', parameters: LONG_PARAMS, items: longItems(10), priority: 'normal' }))
  h.engine.cancel(id)
  h.drain()
  eq(h.engine.getJob(id)!.status, 'cancelled', '排队中取消 → cancelled')
  eq(h.runs.length, 0, '排队取消不出稿')
}
{
  const h = makeHarness()
  const id = jobIdOf(h.engine.enqueue({ scenario: '算到一半取消', parameters: LONG_PARAMS, items: longItems(40), priority: 'normal' }))
  h.tick(); h.tick(); h.tick()
  h.engine.cancel(id)
  h.drain()
  eq(h.engine.getJob(id)!.status, 'cancelled', '计算中取消 → 切点边界终止')
  eq(h.chunkLog.filter(c => c.job === id).length, 3, '取消后不再推进任何切点')
  eq(h.runs.length, 0, '在算任务取消后不出稿')
}
{
  // 算完但收尾写入失败（ready+finalizeError）后取消，再点重试也不能出稿
  const runs: Snapshot[] = []
  const publisher: JobPublisher = {
    publish() { return '模拟存储不可用' },
    findRun(jobId) { return runs.find(r => r.jobId === jobId) },
  }
  const h = makeHarness({ publisher })
  const id = jobIdOf(h.engine.enqueue({ scenario: '收尾失败后取消', parameters: URGENT_PARAMS, items: urgentItems(), priority: 'normal' }))
  h.drain()
  eq(h.engine.getJob(id)!.status, 'ready', '计算完成但收尾失败，停在 ready')
  h.engine.cancel(id)
  h.engine.retryFinalize(id)
  h.drain()
  eq(h.engine.getJob(id)!.status, 'cancelled', 'ready 状态取消 → cancelled')
  eq(runs.length, 0, '取消的任务即使结果已算完也不出稿')
}

// ── 6. 重试收尾幂等：不重算、不重复出稿；跨存储中断去重 ─────────────
console.log('\n[6] 重试收尾与幂等')
{
  const runs: Snapshot[] = []
  let failures = 1
  const publisher: JobPublisher = {
    publish(run) {
      if (failures > 0) { failures -= 1; return '浏览器无法保存本次更改，请释放存储空间后重试。' }
      runs.push(run); return ''
    },
    findRun(jobId) { return runs.find(r => r.jobId === jobId) },
  }
  const h = makeHarness({ publisher })
  const id = jobIdOf(h.engine.enqueue({ scenario: '重试收尾', parameters: URGENT_PARAMS, items: urgentItems(), priority: 'normal' }))
  h.drain()
  const job = h.engine.getJob(id)!
  eq(job.status, 'ready', '首次收尾失败保持 ready')
  assert(Boolean(job.finalizeError), '记录收尾错误信息')
  eq(runs.length, 0, '失败未写入稿件')

  h.engine.retryFinalize(id)
  eq(runs.length, 1, '重试收尾成功，生成一份章节稿')
  eq(h.engine.getJob(id)!.status, 'done', '重试后 done')
  const chunksAfterCompute = h.chunkLog.filter(c => c.job === id).length
  h.engine.retryFinalize(id)
  h.engine.retryFinalize(id)
  eq(runs.length, 1, '多次重试不重复生成章节稿')
  eq(h.chunkLog.filter(c => c.job === id).length, chunksAfterCompute, '重试收尾不重新计算切点')

  // 模拟“工作区稿件已写入、队列 done 标记未落盘”的中断窗口：新引擎恢复 ready 记录
  const persistedJob = structuredClone(h.storage.saved().find(j => j.id === id)!) as QueuedJob
  const crashed: QueuedJob = { ...persistedJob, status: 'ready', runId: undefined, finalizeError: '模拟关页中断' }
  const storage2 = memoryQueueStorage([crashed])
  const publisher2: JobPublisher = {
    publish(run) { runs.push(run); return '' }, // 若被错误调用会造成重复
    findRun(jobId) { return runs.find(r => r.jobId === jobId) },
  }
  const e2 = createQueueEngine({ storage: storage2, publisher: publisher2, schedule: cb => queueMicrotask(cb), sliceSteps: 1 })
  eq(runs.length, 1, '恢复收尾按 jobId 找到已有稿件，不重复发布')
  eq(e2.getJob(id)!.status, 'done', '恢复后任务补记为 done')
  eq(e2.getJob(id)!.runId, runs[0]!.id, 'runId 指回已有快照')
}

// ── 7. 同优先级 FIFO，多任务调度顺序 ────────────────────────────────
console.log('\n[7] 队列顺序')
{
  const h = makeHarness()
  const n1 = jobIdOf(h.engine.enqueue({ scenario: '普通一', parameters: URGENT_PARAMS, items: oneMarker('N1', 100), priority: 'normal' }))
  const n2 = jobIdOf(h.engine.enqueue({ scenario: '普通二', parameters: URGENT_PARAMS, items: oneMarker('N2', 200), priority: 'normal' }))
  const u1 = jobIdOf(h.engine.enqueue({ scenario: '急件', parameters: URGENT_PARAMS, items: oneMarker('U1', 300), priority: 'urgent' }))
  h.drain()
  eq(h.runs.map(r => r.jobId), [u1, n1, n2], '急件最先，普通任务按提交顺序')
}

console.log(`\n结果：${passed} 通过，${failed} 失败`)
if (failed > 0) process.exit(1)
