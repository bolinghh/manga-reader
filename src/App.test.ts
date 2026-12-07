import { createPinia, setActivePinia } from 'pinia'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App.vue'
import type { Comic, ReaderFile } from './types'

const mocks = vi.hoisted(() => ({ resolveFiles: vi.fn(), close: vi.fn(), alert: vi.fn() }))
vi.mock('./stores/library', () => ({ useLibrary: () => ({ load: async () => {}, resolveFiles: mocks.resolveFiles }) }))
vi.mock('./stores/translationJobs', () => ({ useTranslationJobs: () => ({ load: async () => {} }) }))
vi.mock('./services/nativeReader', () => ({ closeNativeReaderFiles: mocks.close }))
vi.mock('./services/nativeFiles', () => ({ listenNativeDrops: vi.fn() }))
vi.mock('./composables/useDialog', () => ({ alertDialog: mocks.alert }))
vi.mock('./components/LibraryView.vue', () => ({ default: { name: 'LibraryView', emits: ['open'], template: '<div />' } }))
vi.mock('./components/ReaderView.vue', () => ({ default: { name: 'ReaderView', props: ['comic', 'files', 'initialPage'], emits: ['open', 'back'], template: '<div>{{ comic.title }}</div>' } }))
vi.mock('./components/TranslationJobsDialog.vue', () => ({ default: { template: '<div />' } }))
vi.mock('./components/AppDialog.vue', () => ({ default: { template: '<div />' } }))

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const book = (id: string) => ({ id, title: id }) as Comic
const pages = (id: string): ReaderFile[] => [{ kind: 'native-resource', sourceToken: id, name: '1.png', type: 'image/png', pageIndex: 0, url: id, thumbnailUrl: id }]
let wrapper: VueWrapper
beforeEach(async () => {
  const pinia = createPinia()
  setActivePinia(pinia)
  mocks.resolveFiles.mockReset(); mocks.close.mockReset().mockResolvedValue(undefined); mocks.alert.mockReset().mockResolvedValue(undefined)
  wrapper = mount(App, { global: { plugins: [pinia] } }); await flushPromises()
})
afterEach(() => wrapper.unmount())
const library = () => wrapper.findComponent({ name: 'LibraryView' })
const reader = () => wrapper.findComponent({ name: 'ReaderView' })

describe('reader navigation ownership', () => {
  it('keeps the latest book and releases a slower obsolete session', async () => {
    const a = deferred<ReaderFile[]>(), b = deferred<ReaderFile[]>()
    mocks.resolveFiles.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    library().vm.$emit('open', book('a')); library().vm.$emit('open', book('b'), 7)
    b.resolve(pages('b')); await flushPromises()
    a.resolve(pages('a')); await flushPromises()
    expect(reader().props('comic').id).toBe('b')
    expect(reader().props('initialPage')).toBe(7)
    expect(mocks.close).toHaveBeenCalledWith(pages('a'))
    expect(mocks.close).not.toHaveBeenCalledWith(pages('b'))
  })
  it('suppresses an obsolete failure after another book opens', async () => {
    const a = deferred<ReaderFile[]>()
    mocks.resolveFiles.mockReturnValueOnce(a.promise).mockResolvedValueOnce(pages('b'))
    library().vm.$emit('open', book('a')); library().vm.$emit('open', book('b'))
    await flushPromises(); a.reject(new Error('obsolete failure')); await flushPromises()
    expect(reader().props('comic').id).toBe('b'); expect(mocks.alert).not.toHaveBeenCalled()
  })
  it('cancels a pending chapter open when returning to the library', async () => {
    mocks.resolveFiles.mockResolvedValueOnce(pages('a'))
    library().vm.$emit('open', book('a')); await flushPromises()
    const b = deferred<ReaderFile[]>(); mocks.resolveFiles.mockReturnValueOnce(b.promise)
    reader().vm.$emit('open', book('b')); reader().vm.$emit('back')
    b.resolve(pages('b')); await flushPromises()
    expect(library().exists()).toBe(true); expect(reader().exists()).toBe(false)
    expect(mocks.close).toHaveBeenCalledWith(pages('b'))
  })
  it('releases a session that finishes after app disposal', async () => {
    const a = deferred<ReaderFile[]>(); mocks.resolveFiles.mockReturnValueOnce(a.promise)
    library().vm.$emit('open', book('a')); wrapper.unmount()
    a.resolve(pages('a')); await flushPromises()
    expect(mocks.close).toHaveBeenCalledWith(pages('a'))
  })
  it('keeps the latest session while previous cleanup is pending', async () => {
    const cleanup = deferred<void>()
    mocks.close.mockResolvedValueOnce(undefined).mockReturnValueOnce(cleanup.promise)
    mocks.resolveFiles.mockResolvedValueOnce(pages('a')).mockResolvedValueOnce(pages('b'))
    library().vm.$emit('open', book('a')); await flushPromises()
    reader().vm.$emit('open', book('b')); await flushPromises()
    cleanup.resolve(); await flushPromises()
    expect(reader().props('comic').id).toBe('b')
    expect(mocks.close).toHaveBeenCalledWith(pages('a'))
  })
  it('keeps the current book usable when the next book fails to open', async () => {
    mocks.resolveFiles.mockResolvedValueOnce(pages('a')).mockRejectedValueOnce(new Error('missing'))
    library().vm.$emit('open', book('a')); await flushPromises()
    reader().vm.$emit('open', book('b')); await flushPromises()
    expect(reader().props('comic').id).toBe('a')
    expect(mocks.close).not.toHaveBeenCalledWith(pages('a'))
    expect(mocks.alert).toHaveBeenCalledOnce()
  })
})
