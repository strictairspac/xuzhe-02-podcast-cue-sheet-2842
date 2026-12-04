import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { workspace } from './core/state'
import { queue } from './core/queue'

const store = createStore(() => ({ state: workspace.state(), queue: queue.snapshot() }))
workspace.subscribe(() => store.setState({ state: workspace.state() }))
queue.subscribe(() => store.setState({ queue: queue.snapshot() }))

export function useWorkspace() {
  return useStore(store).state
}

export function useQueue() {
  return useStore(store).queue
}

export { workspace, queue }
