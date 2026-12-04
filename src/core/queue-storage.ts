import { meta } from './workspace'
import type { QueuedJob } from './types'

const queueKey = meta.slug + ':queue:v1'

export type QueueStorage = {
  load(): QueuedJob[] | undefined
  save(jobs: QueuedJob[]): string
}

// 浏览器存储：队列进度与检查点独立于工作区状态，避免每个切点都重写整份演算历史。
export const localStorageQueueStorage: QueueStorage = {
  load() {
    try {
      const data = JSON.parse(localStorage.getItem(queueKey) ?? 'null') as { version?: number; jobs?: QueuedJob[] } | null
      if (!data || !Array.isArray(data.jobs)) return undefined
      return data.jobs
    } catch {
      return undefined
    }
  },
  save(jobs) {
    try {
      localStorage.setItem(queueKey, JSON.stringify({ version: 1, jobs }))
      return ''
    } catch {
      return '队列进度无法写入浏览器存储，请释放存储空间后重试；已完成的稿件仍可在发布单查看。'
    }
  },
}

// 确定性测试用内存存储；save 深拷贝，模拟刷新后重新加载。
export function memoryQueueStorage(initial: QueuedJob[] = []): QueueStorage & { saved(): QueuedJob[] } {
  let stored: QueuedJob[] = structuredClone(initial)
  return {
    load: () => structuredClone(stored),
    save(jobs) {
      stored = structuredClone(jobs)
      return ''
    },
    saved: () => structuredClone(stored),
  }
}
