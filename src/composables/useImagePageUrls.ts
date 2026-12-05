import { reactive } from 'vue'
import type { ReaderFile } from '../types'
import { readerFileBlob } from '../services/readerFiles'
import { autoCropFileToUrl } from '../utils/autoCrop'

interface PageUrlOptions {
  files: () => ReaderFile[]; autoCrop: () => boolean; disposed: () => boolean
  holdsUrl: (url: string) => boolean; inActiveRange: (index: number) => boolean
  onRelease: (index: number) => void; onClear: () => void
}
/** Owns object URLs while accounting for still-visible buffers and stale asynchronous reads. */
export function useImagePageUrls(options: PageUrlOptions) {
  const urlCache = reactive(new Map<number, string>())
  const urlPending = new Map<number, Promise<string>>()
  const objectUrls = new Set<number>(), retiredUrls = new Set<string>()
  let sourceGeneration = 0
  function flushRetiredUrls() {
    for (const url of retiredUrls) {
      if (!options.holdsUrl(url)) { URL.revokeObjectURL(url); retiredUrls.delete(url) }
    }
  }
  function urlFor(i: number): string {
    return i < 0 || i >= options.files().length ? '' : (urlCache.get(i) || '')
  }
  async function ensurePageUrl(i: number): Promise<string> {
    if (i < 0 || i >= options.files().length) return ''
    const cached = urlCache.get(i)
    if (cached) return cached
    const pending = urlPending.get(i)
    if (pending) return pending
    const generation = sourceGeneration
    const task: Promise<string> = (async () => {
      const source = options.files()[i]
      let url = ''
      let objectUrl = false
      if (options.autoCrop()) {
        url = await autoCropFileToUrl(await materialize(i))
        objectUrl = true
      } else if (source.kind === 'native-resource') {
        url = source.url
      } else if (source.kind === 'native-path') {
        url = URL.createObjectURL(await materialize(i))
        objectUrl = true
      } else {
        const file = await materialize(i)
        url = URL.createObjectURL(file)
        objectUrl = true
      }
      // A late handle read from an obsolete jump must not resurrect an out-of-window page.
      if (options.disposed() || generation !== sourceGeneration || !options.inActiveRange(i)) {
        if (objectUrl) URL.revokeObjectURL(url)
        return ''
      }
      urlCache.set(i, url)
      if (objectUrl) objectUrls.add(i)
      return url
    })().finally(() => { if (urlPending.get(i) === task) urlPending.delete(i) })
    urlPending.set(i, task)
    return task
  }
  function releaseUrl(i: number) {
    const u = urlCache.get(i)
    if (u) {
      if (objectUrls.has(i)) {
        if (options.holdsUrl(u)) retiredUrls.add(u)
        else URL.revokeObjectURL(u)
      }
      objectUrls.delete(i)
      urlCache.delete(i)
      options.onRelease(i)
    }
  }
  function releaseAllUrls() {
    for (const i of [...urlCache.keys()]) releaseUrl(i)
    options.onClear()
    flushRetiredUrls()
  }
  async function materialize(i: number): Promise<File> {
    const source = options.files()[i]
    const blob = await readerFileBlob(source)
    return blob instanceof File ? blob : new File([blob], source.name, { type: source.type })
  }

  function invalidate() { sourceGeneration++; urlPending.clear(); releaseAllUrls() }
  return { urlCache, urlFor, ensurePageUrl, releaseUrl, releaseAllUrls, flushRetiredUrls, materialize, invalidate }
}
