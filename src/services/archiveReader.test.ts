import JSZip from 'jszip'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openArchiveIndex } from './archiveCore'
import { closeBrowserArchiveFiles, openBrowserArchiveReader, readArchivePage } from './archiveReader'
import type { ArchiveWorkerRequest, ArchiveWorkerResponse } from './archiveReaderProtocol'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { storedRar } from '../test/rarFixture'

class PageWorker {
  static instances: PageWorker[] = []
  onmessage: ((event: MessageEvent<ArchiveWorkerResponse>) => void) | null = null
  onerror: (() => void) | null = null
  messages: ArchiveWorkerRequest[] = []
  terminate = vi.fn()
  autoRead = true
  constructor() { PageWorker.instances.push(this) }
  postMessage(message: ArchiveWorkerRequest) {
    this.messages.push(message)
    if (message.action === 'open') queueMicrotask(() => this.reply({ id: message.id, pages: Array.from({ length: 100 }, (_, i) => ({ name: `${i + 1}.png`, type: 'image/png', size: 1 })) }))
    else if (this.autoRead) queueMicrotask(() => this.reply({ id: message.id, data: new Uint8Array([message.index]).buffer }))
  }
  reply(response: ArchiveWorkerResponse) { this.onmessage?.({ data: response } as MessageEvent<ArchiveWorkerResponse>) }
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); PageWorker.instances = [] })
describe('lazy browser archive sessions', () => {
  it('reads a real RAR with the WASM decoder in natural order across independent requests', async () => {
    const wasm = readFileSync(resolve('node_modules/node-unrar-js/dist/js/unrar.wasm'))
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new Uint8Array(wasm).buffer })))
    const data = storedRar([{ name: '10.png', data: new TextEncoder().encode('ten') }, { name: '2.png', data: new TextEncoder().encode('two') }])
    const source = await openArchiveIndex(data, 'stored.cbr')
    expect(source.pages.map(page => page.name)).toEqual(['2.png', '10.png'])
    const text = (file: File) => new Promise<string>(resolve => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(file) })
    expect(await text(await source.read(1))).toBe('ten')
    expect(await text(await source.read(0))).toBe('two')
    source.close()
  })
  it('indexes a ZIP without expanding any page, then reads only the requested entry', async () => {
    const zip = new JSZip(); zip.file('10.png', 'ten'); zip.file('2.png', 'two'); zip.file('1.png', 'one')
    const data = await zip.generateAsync({ type: 'arraybuffer' }), loaded = await JSZip.loadAsync(data)
    const calls = Object.values(loaded.files).map(file => vi.spyOn(file, 'async'))
    vi.spyOn(JSZip, 'loadAsync').mockResolvedValue(loaded)
    const index = await openArchiveIndex(data, 'lazy.cbz')
    expect(index.pages.map(page => page.name)).toEqual(['1.png', '2.png', '10.png'])
    expect(calls.every(call => call.mock.calls.length === 0)).toBe(true)
    expect((await index.read(1)).name).toBe('2.png')
    expect(calls.map(call => call.mock.calls.length)).toEqual([0, 1, 0])
    index.close(); await expect(index.read(0)).rejects.toThrow('会话已关闭')
  })
  it('returns metadata before any worker page read and shares repeated requests', async () => {
    vi.stubGlobal('Worker', PageWorker)
    const files = await openBrowserArchiveReader(new ArrayBuffer(1), 'lazy.cbz'), worker = PageWorker.instances[0]!
    expect(files).toHaveLength(100); expect(worker.messages.map(message => message.action)).toEqual(['open'])
    const first = await Promise.all([readArchivePage(files[0]!.sourceToken, 50), readArchivePage(files[0]!.sourceToken, 50)])
    expect(first[0]).toBe(first[1]); expect(first[0]!.name).toBe('51.png')
    expect(worker.messages.filter(message => message.action === 'read')).toHaveLength(1)
    closeBrowserArchiveFiles(files); expect(worker.terminate).toHaveBeenCalledTimes(1)
  })
  it('evicts distant expanded pages after eight reads and can reread them', async () => {
    vi.stubGlobal('Worker', PageWorker)
    const files = await openBrowserArchiveReader(new ArrayBuffer(1), 'lazy.cbz'), token = files[0]!.sourceToken
    for (let index = 0; index < 9; index++) await readArchivePage(token, index)
    await readArchivePage(token, 8); await readArchivePage(token, 0)
    const reads = PageWorker.instances[0]!.messages.filter(message => message.action === 'read')
    expect(reads).toHaveLength(10)
    closeBrowserArchiveFiles(files)
  })
  it('cancels only the caller while another consumer of the same page succeeds', async () => {
    vi.stubGlobal('Worker', PageWorker)
    const files = await openBrowserArchiveReader(new ArrayBuffer(1), 'lazy.cbz'), worker = PageWorker.instances[0]!
    worker.autoRead = false
    const control = new AbortController(), token = files[0]!.sourceToken
    const first = readArchivePage(token, 1, control.signal).catch(cause => cause.name)
    const second = readArchivePage(token, 1)
    await vi.waitFor(() => expect(worker.messages).toHaveLength(2))
    control.abort(); worker.reply({ id: worker.messages[1]!.id, data: new ArrayBuffer(1) })
    expect(await first).toBe('AbortError'); expect((await second).name).toBe('2.png')
    closeBrowserArchiveFiles(files)
  })
  it('rejects queued and running reads on close without affecting an independent session', async () => {
    vi.stubGlobal('Worker', PageWorker)
    const a = await openBrowserArchiveReader(new ArrayBuffer(1), 'a.cbz'), b = await openBrowserArchiveReader(new ArrayBuffer(1), 'b.cbz')
    PageWorker.instances[0]!.autoRead = false
    const first = readArchivePage(a[0]!.sourceToken, 0).catch(cause => cause.name)
    const queued = readArchivePage(a[0]!.sourceToken, 1).catch(cause => cause.name)
    await vi.waitFor(() => expect(PageWorker.instances[0]!.messages).toHaveLength(2))
    closeBrowserArchiveFiles(a)
    expect(await first).toBe('AbortError'); expect(await queued).toBe('AbortError')
    expect((await readArchivePage(b[0]!.sourceToken, 0)).name).toBe('1.png')
    await expect(readArchivePage(a[0]!.sourceToken, 0)).rejects.toThrow('会话已关闭')
    closeBrowserArchiveFiles(b)
  })
})
