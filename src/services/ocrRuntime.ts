import { invoke, isTauri } from '@tauri-apps/api/core'
import { waitWithSignal } from '../utils/taskQueue'

const starts = new Map<string, Promise<void>>()
/** Start ownership lives in Rust; callers can cancel their wait without cancelling other readers. */
export async function ensureOCRRuntime(endpoint: string, signal: AbortSignal) {
  if (!isTauri()) return
  endpoint = new URL(endpoint).origin
  let task = starts.get(endpoint)
  if (!task) {
    task = invoke<void>('start_local_ocr', { endpoint }).finally(() => starts.delete(endpoint))
    starts.set(endpoint, task)
  }
  await waitWithSignal(task, signal)
}
