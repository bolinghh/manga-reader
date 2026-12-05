import JSZip from 'jszip'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLibrary } from './library'
import * as archive from '../services/archiveCore'
import { readerFileBlob } from '../services/readerFiles'
import { closeNativeReaderFiles } from '../services/nativeReader'
class FailingImage {
  onerror: (() => void) | null = null
  set src(_value: string) { queueMicrotask(() => this.onerror?.()) }
}
async function archiveFile() {
  const zip = new JSZip()
  for (let i = 1; i <= 100; i++) zip.file(`${i}.png`, `page-${i}`)
  const data = await zip.generateAsync({ type: 'arraybuffer' })
  const file = new File([data], 'lazy.cbz', { lastModified: 10 })
  Object.defineProperty(file, 'arrayBuffer', { value: vi.fn(async () => data.slice(0)) })
  return file
}
const bytes = (blob: Blob) => new Promise<string>(resolve => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(blob) })
beforeEach(async () => {
  setActivePinia(createPinia()); await useLibrary().clearAll()
  vi.stubGlobal('Worker', undefined); vi.stubGlobal('Image', FailingImage)
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cover'); vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
describe('lazy archive library imports', () => {
  it('imports only the cover, restores lazy sources after reload and keeps independent sessions', async () => {
    const readPages: number[] = [], open = archive.openArchiveIndex
    vi.spyOn(archive, 'openArchiveIndex').mockImplementation(async (...args) => {
      const source = await open(...args), read = source.read
      source.read = async index => { readPages.push(index); return read(index) }
      return source
    })
    const lib = useLibrary(), result = await lib.importArchive(await archiveFile())
    expect(result.durability).toBe('permanent'); expect(readPages).toEqual([0])
    expect(result.added[0]!.totalPages).toBe(100); expect(result.added[0]!.source.files).toEqual([])
    expect(result.added[0]!.source.archive).toBeUndefined()
    setActivePinia(createPinia()); const reloaded = useLibrary(); await reloaded.load()
    const a = await reloaded.resolveFiles(reloaded.comics[0]!), b = await reloaded.resolveFiles(reloaded.comics[0]!)
    expect(a).toHaveLength(100); expect(b).toHaveLength(100)
    expect(a.every(page => page.kind === 'archive-page')).toBe(true)
    expect(readPages).toEqual([0])
    expect(await bytes(await readerFileBlob(a[49]!))).toBe('page-50')
    await closeNativeReaderFiles(a)
    expect(await bytes(await readerFileBlob(b[99]!))).toBe('page-100')
    await closeNativeReaderFiles(b)
    expect((await reloaded.batchImportFromInput([await archiveFile()] as unknown as FileList)).skipped).toHaveLength(1)
  })
  it('keeps the original archive readable when IndexedDB persistence fails', async () => {
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      if (this.name === 'blobs') throw new DOMException('full', 'QuotaExceededError')
      return put.apply(this, args)
    })
    const lib = useLibrary(), result = await lib.importArchive(await archiveFile())
    expect(result.durability).toBe('session'); expect(result.added[0]!.source.archive).toBeDefined()
    await lib.load()
    expect(lib.comics[0]!.source.status).toBe('available')
    const files = await lib.resolveFiles(lib.comics[0]!)
    expect(await bytes(await readerFileBlob(files[9]!))).toBe('page-10')
    await closeNativeReaderFiles(files)
  })
})
