// 漫画归档解压：CBZ/CBR、ZIP/RAR。
// - CBZ / zip：纯 JS（jszip），无 wasm 依赖，绝对稳定。
// - CBR / rar：node-unrar-js（Emscripten wasm）。通过 `?url` 预取 wasm 二进制并传入
//   `wasmBinary`，避免库内部 XHR 在 COOP/COEP 跨源隔离下失败（同域且走同一份二进制）。
// 返回值统一为按文件名自然序排列的图片 File[]。

// @ts-ignore - Vite ?url 资源导入（vite/client 已声明 *?url 为 string）
import wasmUrl from 'node-unrar-js/dist/js/unrar.wasm?url'
import JSZip from 'jszip'
import { createTaskQueue } from '../utils/taskQueue'

const IMAGE_RE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i
const isImage = (n: string) => IMAGE_RE.test(n)
const MAX_EXPANDED = 768 * 1024 * 1024
const MAX_PAGE = 128 * 1024 * 1024
function checkSize(size: number, total: number) {
  if (size > MAX_PAGE || total > MAX_EXPANDED) throw new Error('解压后的图片过大，请使用桌面版按页读取。')
}
let wasmPromise: Promise<ArrayBuffer> | undefined

const MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
}
function mimeOf(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return MIME[ext] || 'application/octet-stream'
}

export interface ArchivePageMeta { name: string; type: string; size: number }
export interface ArchiveIndex { pages: ArchivePageMeta[]; read(index: number): Promise<File>; close(): void }
const rarQueue = createTaskQueue(1)
const naturalOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** Read the directory first; expand image bytes only when a page is requested. */
export async function openArchiveIndex(data: ArrayBuffer, name: string): Promise<ArchiveIndex> {
  if (data.byteLength > 500 * 1024 * 1024) throw new Error('压缩包超过 500MB，请使用桌面版按页读取。')
  let closed = false
  const check = (index: number, length: number) => {
    if (closed) throw new Error('压缩包读取会话已关闭。')
    if (!Number.isInteger(index) || index < 0 || index >= length) throw new Error('页码超出范围。')
  }
  if (/\.(cbz|zip)$/i.test(name)) {
    let zip: JSZip | null = await JSZip.loadAsync(new Uint8Array(data))
    let entries = Object.values(zip.files).filter(entry => !entry.dir && isImage(entry.name)).sort((a, b) => naturalOrder.compare(a.name, b.name))
    let total = 0
    const pages = entries.map(entry => {
      const size = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize || 0
      total += size; checkSize(size, total)
      const pageName = entry.name.split('/').pop() || entry.name
      return { name: pageName, type: mimeOf(pageName), size }
    })
    return {
      pages,
      async read(index) {
        check(index, pages.length)
        const bytes = await entries[index]!.async('uint8array')
        check(index, pages.length); checkSize(bytes.byteLength, total)
        return new File([toBlobPart(bytes)], pages[index]!.name, { type: pages[index]!.type })
      },
      close() { closed = true; entries = []; zip = null },
    }
  }
  if (!/\.(cbr|rar)$/i.test(name)) throw new Error('不支持的压缩包格式，仅支持 CBZ / CBR。')
  const { createExtractorFromData } = await import('node-unrar-js')
  wasmPromise ||= fetch(wasmUrl).then(response => { if (!response.ok) throw new Error('无法加载 RAR 解压组件'); return response.arrayBuffer() }).catch(error => { wasmPromise = undefined; throw error })
  const wasmBinary = await wasmPromise
  let archiveData: ArrayBuffer | null = data
  const headers = await rarQueue.run(async () => {
    try {
      const extractor = await createExtractorFromData({ data, wasmBinary })
      return [...extractor.getFileList().fileHeaders].filter(header => !header.flags.directory && isImage(header.name)).sort((a, b) => naturalOrder.compare(a.name, b.name))
    } finally {
      // The binding retains its latest extractor; an empty input releases the last page's bytes.
      await createExtractorFromData({ data: new ArrayBuffer(0), wasmBinary })
    }
  }, new AbortController().signal)
  let total = 0
  const pages = headers.map(header => {
    total += header.unpSize; checkSize(header.unpSize, total)
    const pageName = header.name.split('/').pop() || header.name
    return { name: pageName, type: mimeOf(pageName), size: header.unpSize }
  })
  return {
    pages,
    read(index) {
      return rarQueue.run(async () => {
        check(index, pages.length)
        try {
          const extractor = await createExtractorFromData({ data: archiveData!, wasmBinary })
          let selected: File | undefined
          // Finish traversal to close UnRAR, including when reading solid RAR archives.
          for (const file of extractor.extract({ files: header => header.name === headers[index]!.name }).files) {
            const bytes = file.extraction
            if (!bytes) continue
            checkSize(bytes.byteLength, total)
            selected = new File([toBlobPart(bytes)], pages[index]!.name, { type: pages[index]!.type })
          }
          check(index, pages.length)
          if (!selected) throw new Error('压缩包页面不存在或损坏。')
          return selected
        } finally { await createExtractorFromData({ data: new ArrayBuffer(0), wasmBinary }) }
      }, new AbortController().signal)
    },
    close() { closed = true; archiveData = null },
  }
}

// 把 Uint8Array 规整为独立 ArrayBuffer, 规避 TS lib 中 Uint8Array<ArrayBufferLike>
// 与 BlobPart(要求 ArrayBufferView<ArrayBuffer>) 的类型不兼容。
function toBlobPart(u: Uint8Array): ArrayBuffer {
  if (u.byteOffset === 0 && u.byteLength === u.buffer.byteLength && u.buffer instanceof ArrayBuffer) {
    return u.buffer
  }
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer
}

export function isArchive(name: string): boolean {
  return /\.(cbz|cbr|zip|rar)$/i.test(name)
}

export function archiveSupported(name: string): boolean {
  const lower = name.toLowerCase()
  return /\.(cbz|zip|cbr|rar)$/.test(lower)
}

type PageSink = (file: File, index: number) => Promise<void>
export async function extractArchiveImages(buf: ArrayBuffer, name: string, onPage?: PageSink): Promise<File[]> {
  const index = await openArchiveIndex(buf, name)
  try {
    const files: File[] = []
    for (let i = 0; i < index.pages.length; i++) {
      const file = await index.read(i)
      if (onPage) await onPage(file, i)
      else files.push(file)
    }
    return files
  } finally {
    index.close()
  }
}
