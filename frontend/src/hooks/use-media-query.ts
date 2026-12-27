import { useCallback, useSyncExternalStore } from 'react'

interface SharedMediaEntry {
  mq: MediaQueryList
  listeners: Set<() => void>
  onChange: () => void
}

const sharedQueries = new Map<string, SharedMediaEntry>()
const getServerSnapshot = () => false

function getEntry(query: string): SharedMediaEntry {
  let entry = sharedQueries.get(query)
  if (!entry) {
    const mq = window.matchMedia(query)
    const listeners = new Set<() => void>()
    const onChange = () => {
      for (const listener of listeners) listener()
    }
    entry = { mq, listeners, onChange }
    sharedQueries.set(query, entry)
  }
  return entry
}

/// 订阅媒体查询（如 `(min-width: 768px)`）。同一查询串全站共享单个 `MediaQueryList` 监听，
/// 避免几十个卡片/布局组件重复注册冗余原生事件监听。
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((onStoreChange: () => void) => {
    const entry = getEntry(query)
    if (entry.listeners.size === 0) {
      entry.mq.addEventListener('change', entry.onChange)
    }
    entry.listeners.add(onStoreChange)
    return () => {
      entry.listeners.delete(onStoreChange)
      if (entry.listeners.size === 0) {
        entry.mq.removeEventListener('change', entry.onChange)
      }
    }
  }, [query])
  const getSnapshot = useCallback(() => getEntry(query).mq.matches, [query])
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
