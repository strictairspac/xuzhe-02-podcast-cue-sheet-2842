import { createQueueEngine } from './queue-engine'
import { localStorageQueueStorage } from './queue-storage'
import { workspace } from './state'

// 全局唯一队列：跨路由存活，关页后凭 localStorage 中的检查点恢复。
export const queue = createQueueEngine({
  storage: localStorageQueueStorage,
  publisher: {
    publish: run => workspace.publishRun(run),
    findRun: jobId => workspace.state().runs.find(run => run.jobId === jobId),
  },
})
