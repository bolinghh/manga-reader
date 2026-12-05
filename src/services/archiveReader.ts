import type { ArchiveReaderFile, ReaderFile } from '../types'
import type { ArchiveIndex, ArchivePageMeta } from './archiveCore'
import type { ArchiveWorkerRequest, ArchiveWorkerResponse } from './archiveReaderProtocol'
import { abortError, createTaskQueue, waitWithSignal } from '../utils/taskQueue'
const PAGE_CACHE_BYTES = 32 * 1024 * 1024, PAGE_CACHE_COUNT = 8
interface Session { read(index: number): Promise<File>; close(): void }
const sessions = new Map<string, Session>()

/** Readers and background tasks own independent sessions with bounded expanded-page caches. */
export async function openBrowserArchiveReader(data: ArrayBuffer, name: string): Promise<ArchiveReaderFile[]> {
  if (data.byteLength > 500 * 1024 * 1024) throw new Error('压缩包超过 500MB，请使用桌面版按页读取。')
  const worker = typeof Worker === 'undefined' ? null : new Worker(new URL('./archiveReader.worker.ts', import.meta.url), { type: 'module' })
  let source: ArchiveIndex | null = null, closed = false, sequence = 0
  let meta: ArchivePageMeta[] = []
  const queue = createTaskQueue(1), control = new AbortController()
  const cached = new Map<number, File>(), jobs = new Map<number, Promise<File>>()
  const requests = new Map<number, { resolve: (value: ArchiveWorkerResponse) => void; reject: (cause: Error) => void }>()
  const token = crypto.randomUUID()
  function close() {
    if (closed) return
    closed = true; control.abort(); worker?.terminate(); source?.close(); source = null
    cached.clear(); jobs.clear(); sessions.delete(token)
    for (const pending of requests.values()) pending.reject(abortError())
    requests.clear()
  }
  function request(message: ArchiveWorkerRequest) {
    return new Promise<ArchiveWorkerResponse>((resolve, reject) => {
      if (closed) { reject(abortError()); return }
      requests.set(message.id, { resolve, reject })
      try { worker!.postMessage(message, message.action === 'open' ? [message.data] : []) }
      catch (cause) { requests.delete(message.id); reject(cause) }
    })
  }
  if (worker) {
    worker.onmessage = (event: MessageEvent<ArchiveWorkerResponse>) => {
      const response = event.data, pending = requests.get(response.id)
      requests.delete(response.id)
      if (response.error) pending?.reject(new Error(response.error))
      else pending?.resolve(response)
    }
    worker.onerror = () => {
      for (const pending of requests.values()) pending.reject(new Error('压缩包读取失败，请重新打开漫画或使用桌面版。'))
      requests.clear(); close()
    }
  }
  try {
    if (worker) meta = (await request({ action: 'open', id: ++sequence, data, name })).pages || []
    else { source = await (await import('./archiveCore')).openArchiveIndex(data, name); meta = source.pages }
    if (!meta.length) { close(); return [] }
    sessions.set(token, {
      close,
      async read(index) {
        if (closed) throw abortError()
        if (!Number.isInteger(index) || index < 0 || index >= meta.length) throw new Error('页码超出范围。')
        const page = cached.get(index)
        if (page) { cached.delete(index); cached.set(index, page); return page }
        let job = jobs.get(index)
        if (!job) {
          job = queue.run(async () => {
            if (closed) throw abortError()
            const file = worker
              ? new File([(await request({ action: 'read', id: ++sequence, index })).data!], meta[index]!.name, { type: meta[index]!.type })
              : await source!.read(index)
            if (closed) throw abortError()
            cached.set(index, file)
            let bytes = [...cached.values()].reduce((sum, value) => sum + value.size, 0)
            while (cached.size > PAGE_CACHE_COUNT || bytes > PAGE_CACHE_BYTES) {
              const first = cached.keys().next().value!
              bytes -= cached.get(first)!.size; cached.delete(first)
            }
            return file
          }, control.signal)
          jobs.set(index, job)
          const created = job
          void job.finally(() => { if (jobs.get(index) === created) jobs.delete(index) }).catch(() => {})
        }
        return waitWithSignal(job, control.signal)
      },
    })
    return meta.map((page, pageIndex) => ({ kind: 'archive-page', name: page.name, type: page.type, sourceToken: token, pageIndex, size: page.size }))
  } catch (cause) { close(); throw cause }
}
export function readArchivePage(sourceToken: string, pageIndex: number, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.reject(abortError())
  const session = sessions.get(sourceToken)
  if (!session) return Promise.reject(new Error('压缩包读取会话已关闭，请重新打开漫画。'))
  const result = session.read(pageIndex)
  return signal ? waitWithSignal(result, signal) : result
}
export function closeBrowserArchiveFiles(files: ReaderFile[]) {
  const tokens = new Set(files.filter(file => file.kind === 'archive-page').map(file => file.sourceToken))
  for (const token of tokens) sessions.get(token)?.close()
}
