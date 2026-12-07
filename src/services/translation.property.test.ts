import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import * as fc from 'fast-check'
import { splitUTF8 } from './translationProviders'
import { clearAllTranslations, glossaryFingerprint, recognitionCacheKey, translationCacheKey } from './translationCache'
import { useTranslation } from '../composables/useTranslation'
import { useTranslationSettings } from '../stores/translation'
import { recognizeTranslation, translateBlocks } from './translation'
import type { Comic, ReaderController } from '../types'
import type { TranslationBlock, TranslationConfig } from '../types/translation'

vi.mock('../utils/translationImage', async (original) => ({
  ...await original<typeof import('../utils/translationImage')>(),
  hashTranslationImage: vi.fn(async (data: string) => `hash-${data}`),
}))
vi.mock('./translation', async (original) => ({
  ...await original<typeof import('./translation')>(),
  recognizeTranslation: vi.fn(),
  translateBlocks: vi.fn(),
}))

const configArb: fc.Arbitrary<TranslationConfig> = fc.record({
  provider: fc.constantFrom<'mymemory' | 'tencent' | 'deepl' | 'libretranslate' | 'compatible' | 'indextranslate'>('mymemory', 'tencent', 'deepl', 'libretranslate', 'compatible', 'indextranslate'),
  ocrEndpoint: fc.constant('http://127.0.0.1:8876'),
  ocrDetector: fc.constantFrom<'auto' | 'rapidocr' | 'ctd'>('auto', 'rapidocr', 'ctd'),
  ocrInpainter: fc.constantFrom<'auto' | 'telea' | 'lama'>('auto', 'telea', 'lama'),
  ocrExecutionProvider: fc.constantFrom<'auto' | 'gpu' | 'cpu'>('auto', 'gpu', 'cpu'),
  endpoint: fc.constant('https://api.example.com/v1'),
  model: fc.constantFrom('gpt-4o-mini', 'Index-Translate-35B-A3B'),
  apiKey: fc.string({ minLength: 5, maxLength: 32 }).map(s => `secret-${s}`),
  secretId: fc.string({ minLength: 5, maxLength: 20 }).map(s => `sid-${s}`),
  email: fc.constant('user@example.com'),
  jsonMode: fc.boolean(),
  sourceLanguage: fc.constantFrom('auto', 'ja', 'en', 'ko'),
  targetLanguage: fc.constantFrom('zh-Hans', 'zh-Hant', 'en'),
  readingDirection: fc.constantFrom<'ltr' | 'rtl'>('ltr', 'rtl'),
})

describe('translation cache, UTF-8 splitting & concurrency race properties (fast-check)', () => {
  beforeEach(async () => {
    localStorage.clear()
    setActivePinia(createPinia())
    await clearAllTranslations()
    const settings = useTranslationSettings()
    settings.provider = 'compatible'
    settings.endpoint = 'https://example.com/v1'
    settings.model = 'test-model'
  })

  it('splitUTF8 preserves exact string concatenation and respects byte limit on arbitrary Unicode', () => {
    const encoder = new TextEncoder()
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), fc.integer({ min: 4, max: 120 }), (text, limit) => {
        const chunks = splitUTF8(text, limit)
        expect(chunks.join('')).toBe(text)
        for (const chunk of chunks) {
          expect(encoder.encode(chunk).length).toBeLessThanOrEqual(limit)
        }
      }),
      { numRuns: 200 },
    )
  })

  it('cache keys never contain credentials and distinguish detector/inpainter/glossary note', () => {
    fc.assert(
      fc.property(configArb, fc.integer({ min: 0, max: 500 }), fc.string({ minLength: 1, maxLength: 20 }), (cfg, page, note) => {
        const comic: Comic = { id: 'c1', title: 'Book', format: 'images', addedAt: 1, lastReadAt: 0, lastPosition: 0, tags: [], source: { type: 'input' } }
        const g1 = glossaryFingerprint([{ source: 'Hero', target: '勇者' }])
        const g2 = glossaryFingerprint([{ source: 'Hero', target: '勇者', note }])
        expect(g1).not.toBe(g2)

        const key = translationCacheKey(comic.id, page, 'img-hash', cfg, g2)
        const rkey = recognitionCacheKey(comic, page, cfg)
        expect(key).not.toContain(cfg.apiKey)
        expect(key).not.toContain(cfg.secretId!)
        expect(key).not.toContain(cfg.email!)
        expect(rkey).not.toContain(cfg.apiKey)

        const altDetector = { ...cfg, ocrDetector: cfg.ocrDetector === 'ctd' ? 'rapidocr' as const : 'ctd' as const }
        expect(translationCacheKey(comic.id, page, 'img-hash', altDetector, g2)).not.toBe(key)
      }),
      { numRuns: 150 },
    )
  })

  it('never leaks page A translations into page B or book B under rapid interleaved paging and switching', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ page: fc.integer({ min: 1, max: 5 }), bookIdx: fc.integer({ min: 0, max: 1 }) }), { minLength: 2, maxLength: 6 }),
        async (steps) => {
          localStorage.clear()
          setActivePinia(createPinia())
          await clearAllTranslations()
          const settings = useTranslationSettings()
          settings.provider = 'compatible'
          settings.endpoint = 'https://example.com/v1'
          settings.model = 'test-model'

          const books: Comic[] = [
            { id: 'book-0', title: 'B0', format: 'images', tags: [], addedAt: 1, lastReadAt: 0, lastPosition: 1, source: { type: 'input' } },
            { id: 'book-1', title: 'B1', format: 'images', tags: [], addedAt: 2, lastReadAt: 0, lastPosition: 1, source: { type: 'input' } },
          ]
          const currentBook = ref(books[0]!)
          const position = ref(1)
          const pendingResolvers: Array<() => void> = []

          vi.mocked(recognizeTranslation).mockReset().mockImplementation(async (frame) => [{
            id: 'b1',
            source: frame.dataUrl,
            translation: '',
            uncertain: false,
            rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
          }])
          vi.mocked(translateBlocks).mockReset().mockImplementation((blocks) => new Promise<TranslationBlock[]>((resolve) => {
            pendingResolvers.push(() => resolve(blocks.map(b => ({ ...b, translation: `T:${b.source}` }))))
          }))

          const capture = vi.fn(async (page: number) => ({ dataUrl: `${currentBook.value.id}:p${page}`, width: 800, height: 1200 }))
          const reader = ref({
            capturePage: capture,
            visiblePages: () => [position.value - 1],
            goTo: (p: number) => { position.value = p },
          } as unknown as ReaderController)

          let translation!: ReturnType<typeof useTranslation>
          const wrapper = mount(defineComponent({
            setup() {
              translation = useTranslation(() => currentBook.value, reader, position, ref(true), () => 'rtl')
              return () => h('div')
            },
          }))
          await flushPromises()

          for (const step of steps) {
            currentBook.value = books[step.bookIdx]!
            position.value = step.page
            await flushPromises()
            void translation.translatePage()
            await flushPromises()
          }
          while (pendingResolvers.length) {
            pendingResolvers.shift()!()
            await flushPromises()
          }

          const activeBookId = currentBook.value.id
          for (const [pageKey, record] of Object.entries(translation.records.value)) {
            expect(record.comicId).toBe(activeBookId)
            expect(record.pageIndex).toBe(Number(pageKey))
            for (const blk of record.blocks) {
              expect(blk.translation).toBe(`T:${activeBookId}:p${record.pageIndex}`)
            }
          }
          wrapper.unmount()
        },
      ),
      { numRuns: 15 },
    )
  })
})
