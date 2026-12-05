import { openArchiveIndex, type ArchiveIndex } from './archiveCore'
import type { ArchiveWorkerRequest } from './archiveReaderProtocol'
let source: ArchiveIndex | undefined
let work = Promise.resolve()
self.onmessage = (event: MessageEvent<ArchiveWorkerRequest>) => {
  work = work.then(async () => {
    const request = event.data
    try {
      if (request.action === 'open') {
        source?.close(); source = await openArchiveIndex(request.data, request.name)
        self.postMessage({ id: request.id, pages: source.pages })
      } else {
        if (!source) throw new Error('压缩包读取会话已关闭。')
        const file = await source.read(request.index), data = await file.arrayBuffer()
        self.postMessage({ id: request.id, data }, { transfer: [data] })
      }
    } catch (cause) { self.postMessage({ id: request.id, error: cause instanceof Error ? cause.message : '压缩包损坏或无法读取。' }) }
  })
}
