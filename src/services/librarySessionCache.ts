// ---- 有界内存缓存 (LRU) ----
// Browser image/PDF sessions are bounded; archives own separate lazy page sources.
// Only evict recoverable entries, preserving imports when browser storage is full.
const SESSION_MAX = 8
const MEMORY_BYTES = 192 * 1024 * 1024
const cachedBytes = (cache: Map<string, File[]>) => [...cache.values()].reduce((sum, files) => sum + files.reduce((size, file) => size + file.size, 0), 0)
// 图片目录与 PDF 的临时文件缓存；压缩包页面由独立阅读会话管理。
export const session = new Map<string, File[]>()
// 已成功持久化(file/archive 字节已落盘)的 comic id -> 逐出其 session 缓存是安全的
export const restorableIds = new Set<string>()

// Map 保序: delete + set 即把 key 移到"最近使用"端, 实现 LRU
function lruTouch<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key)
  if (value === undefined) return undefined
  map.delete(key)
  map.set(key, value)
  return value
}
export function sessionGet(id: string): File[] | undefined {
  return lruTouch(session, id)
}
export function sessionSet(id: string, files: File[]) {
  session.delete(id)
  session.set(id, files)
  if (session.size <= SESSION_MAX && cachedBytes(session) <= MEMORY_BYTES) return
  // 从最久未使用端开始逐出, 但只动「可恢复」条目; 仅会话内的图片保留, 避免丢数据
  for (const key of [...session.keys()]) {
    if (session.size <= SESSION_MAX && cachedBytes(session) <= MEMORY_BYTES) break
    if (restorableIds.has(key)) session.delete(key)
  }
}
