import type { Finding, Item, Parameters, Result } from '../core/types'

export type Cut = { item: Item; at: number; anchor: boolean }
export type Plan = { cuts: Cut[]; anchors: number; shift: number }
export type PlanMap = Map<number, Plan>

export function emptyPlan(): Plan {
  return { cuts: [], anchors: 0, shift: 0 }
}

function preferred(candidate: Plan, current: Plan): boolean {
  if (candidate.cuts.length !== current.cuts.length) return candidate.cuts.length > current.cuts.length
  if (candidate.anchors !== current.anchors) return candidate.anchors > current.anchors
  return candidate.shift < current.shift
}

export function formatTime(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

// 按编辑建议的先后顺序（建议时间升序，同刻按 id）排列启用标记。
export function activeItems(items: Item[]): Item[] {
  return items
    .filter(item => item.values.include === '采用')
    .sort((left, right) => Number(left.values.at) - Number(right.values.at) || left.id.localeCompare(right.id))
}

export function isDurationInvalid(p: Parameters): boolean {
  const duration = Number(p.duration)
  return !Number.isFinite(duration) || duration < Number(p.minimum)
}

export function durationShortResult(): Result {
  return {
    headline: '总时长不足以生成章节',
    summary: '请减少最短章节秒数或修正总时长。',
    metrics: [], findings: [], plot: { title: '发布章节跨度', unit: 's', variant: 'bars', marks: [] },
  }
}

// 单个标记的 DP 推进：枚举自身与容差内静音锚，返回新的前沿状态表。
// 纯函数，不修改入参状态；队列按标记逐块调用并把结果写入检查点。
export function advancePlanMap(states: PlanMap, item: Item, p: Parameters): PlanMap {
  const duration = Number(p.duration)
  const minimum = Number(p.minimum)
  const tolerance = Number(p.tolerance)
  const raw = Number(item.values.at)
  const silence = Number(item.values.silence)
  const nearby = Math.abs(raw - silence) <= tolerance
  const options: Array<{ at: number; anchor: boolean }> = [{ at: raw, anchor: nearby && silence === raw }]
  if (nearby && silence !== raw) options.push({ at: silence, anchor: true })
  const next = new Map(states)
  for (const [last, plan] of states) {
    for (const option of options) {
      if (!(option.at - last >= minimum && duration - option.at >= minimum)) continue
      const candidate: Plan = {
        cuts: [...plan.cuts, { ...option, item }],
        anchors: plan.anchors + Number(option.anchor),
        shift: plan.shift + Math.abs(option.at - raw),
      }
      const stored = next.get(option.at)
      if (!stored || preferred(candidate, stored)) next.set(option.at, candidate)
    }
  }
  return next
}

// 从完整前沿状态收敛出章节稿（指标、逐条结论、跨度图）。
export function buildResult(states: PlanMap, active: Item[], p: Parameters): Result {
  if (isDurationInvalid(p)) return durationShortResult()
  const empty = emptyPlan()
  const plan = [...states.values()].reduce((best, choice) => preferred(choice, best) ? choice : best, empty)
  const used = new Map(plan.cuts.map(cut => [cut.item.id, cut]))
  const minimum = Number(p.minimum)
  const duration = Number(p.duration)
  const tolerance = Number(p.tolerance)
  const findings: Finding[] = active.map(item => {
    const cut = used.get(item.id)
    if (!cut) return { id: item.id, title: item.name, detail: '保留这一切点会缩短相邻章节，或与更优方案冲突。', value: formatTime(Number(item.values.at)), tone: 'warn' }
    return { id: item.id, title: item.name, detail: `从 ${formatTime(Number(item.values.at))} 出发，${cut.anchor ? '贴合静音锚' : '沿用编辑建议'}。`, value: formatTime(cut.at), tone: 'good' }
  })
  const chapters = [{ label: '开场', at: 0 }, ...plan.cuts.map(cut => ({ label: cut.item.name, at: cut.at }))]
  return {
    headline: `可用切点 ${plan.cuts.length} 处`,
    summary: `已编排 ${chapters.length} 段章节，保留片首与片尾，最短段不低于 ${minimum} 秒。`,
    metrics: [
      { label: '章节总数', value: String(chapters.length), detail: `节目长度 ${formatTime(duration)}` },
      { label: '静音锚点', value: String(plan.anchors), detail: `吸附半径 ±${tolerance} s` },
      { label: '位移总量', value: `${plan.shift} s`, detail: '已选切点距编辑建议的偏移之和' },
    ],
    findings,
    plot: {
      title: '发布章节跨度', unit: 's', variant: 'bars',
      marks: chapters.map((chapter, index) => ({ label: chapter.label, value: (chapters[index + 1]?.at ?? duration) - chapter.at, limit: minimum })),
    },
  }
}

export function evaluate(items: Item[], p: Parameters): Result {
  if (isDurationInvalid(p)) return durationShortResult()
  const active = activeItems(items)
  let states: PlanMap = new Map([[0, emptyPlan()]])
  for (const item of active) states = advancePlanMap(states, item, p)
  return buildResult(states, active, p)
}
