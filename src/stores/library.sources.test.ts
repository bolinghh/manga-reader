import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useLibrary } from './library'
import { clearNativeReaderCache } from '../services/nativeReader'
vi.mock('../services/nativeReader', () => ({
  clearNativeReaderCache: vi.fn(async () => {}),
  closeNativeReaderFiles: vi.fn(async () => {}),
  openNativeReaderSource: vi.fn(async () => []),
}))
beforeEach(async () => { setActivePinia(createPinia()); await useLibrary().clearAll(); vi.mocked(clearNativeReaderCache).mockClear() })
async function book(path: string, directory = false) {
  return useLibrary().addComic({ title: path, format: 'images', source: directory
    ? { type: 'native-dir', rootPath: path, pagePaths: [`${path}/1.png`], status: 'available' }
    : { type: 'native-file', path, status: 'available' } })
}
describe('native source change isolation', () => {
  it('invalidates only the changed archive and keeps sibling caches', async () => {
    const lib = useLibrary(), a = await book('C:/review/A.cbz'), b = await book('C:/review/B.cbz')
    await lib.markSourcesChanged('C:/review', ['C:/review/A.cbz'])
    expect(lib.comics.find(c => c.id === a.id)!.source.status).toBe('content-changed')
    expect(lib.comics.find(c => c.id === b.id)!.source.status).toBe('available')
    expect(clearNativeReaderCache).toHaveBeenCalledExactlyOnceWith('C:/review/A.cbz')
    await lib.load()
    expect(lib.comics.find(c => c.id === b.id)!.source.status).toBe('available')
  })
  it('handles Windows separators and directory boundaries', async () => {
    const lib = useLibrary(), a = await book('C:/review/A', true), b = await book('C:/review/AB', true)
    await lib.markSourcesChanged('c:\\REVIEW\\', ['C:\\review\\A\\1.png'])
    expect(lib.comics.find(c => c.id === a.id)!.source.status).toBe('content-changed')
    expect(lib.comics.find(c => c.id === b.id)!.source.status).toBe('available')
  })
  it('invalidates descendants on a parent directory event without matching similarly named roots', async () => {
    const lib = useLibrary(), a = await book('C:/review/A', true), outside = await book('C:/review-other/A', true)
    await lib.markSourcesChanged('C:/review', ['C:/review'])
    expect(lib.comics.find(c => c.id === a.id)!.source.status).toBe('content-changed')
    expect(lib.comics.find(c => c.id === outside.id)!.source.status).toBe('available')
  })
  it('conservatively invalidates only the watched root when paths are unavailable', async () => {
    const lib = useLibrary(), a = await book('C:/review/A.cbz'), b = await book('C:/other/B.cbz')
    await lib.markSourcesChanged('C:/review', [])
    expect(lib.comics.find(c => c.id === a.id)!.source.status).toBe('content-changed')
    expect(lib.comics.find(c => c.id === b.id)!.source.status).toBe('available')
  })
})
