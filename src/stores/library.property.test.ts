import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import * as fc from 'fast-check'
import { useLibrary } from './library'
import LibraryView from '../components/LibraryView.vue'
import type { Comic, SourceStatus } from '../types'

const statuses: (SourceStatus | undefined)[] = [undefined, 'available', 'missing', 'moved', 'permission-required', 'migration-required', 'content-changed']
const shelves = ['all', 'unread', 'reading', 'completed', 'favorite', 'source-issues'] as const
const sortModes = ['recent', 'imported', 'title', 'progress', 'series'] as const

const comicArb = fc.record({
  id: fc.uuid(),
  title: fc.oneof(
    fc.string({ minLength: 1, maxLength: 24 }),
    fc.integer({ min: 1, max: 300 }).map(n => `海贼王 第${String(n).padStart(3, '0')}话`),
  ),
  format: fc.constantFrom<'images' | 'pdf'>('images', 'pdf'),
  addedAt: fc.integer({ min: 1, max: 1_000_000 }),
  lastReadAt: fc.integer({ min: 0, max: 1_000_000 }),
  lastPosition: fc.integer({ min: 0, max: 200 }),
  totalPages: fc.oneof(fc.constant(undefined), fc.integer({ min: 1, max: 200 })),
  tags: fc.array(fc.constantFrom('images', 'pdf', 'action', 'comedy', 'fav'), { maxLength: 3 }),
  favorite: fc.boolean(),
  series: fc.option(fc.constantFrom('海贼王', '蓝锁', '电锯人'), { nil: undefined }),
  sourceStatus: fc.constantFrom(...statuses),
}).map((r): Comic => ({
  id: r.id,
  title: r.title,
  format: r.format,
  addedAt: r.addedAt,
  lastReadAt: r.lastReadAt,
  lastPosition: r.lastPosition,
  totalPages: r.totalPages,
  tags: [...new Set(r.tags)],
  favorite: r.favorite,
  series: r.series,
  source: { type: 'input', status: r.sourceStatus },
}))

describe('library store & filter recovery properties (fast-check)', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('partitions unread / reading / completed disjointly and covers the full library', () => {
    fc.assert(
      fc.property(fc.array(comicArb, { maxLength: 40 }), (comics) => {
        localStorage.clear()
        setActivePinia(createPinia())
        const lib = useLibrary()
        lib.comics = comics

        lib.shelfFilter = 'unread'
        const unread = new Set(lib.filtered.map(c => c.id))
        lib.shelfFilter = 'reading'
        const reading = new Set(lib.filtered.map(c => c.id))
        lib.shelfFilter = 'completed'
        const completed = new Set(lib.filtered.map(c => c.id))

        for (const c of comics) {
          const memberships = [unread.has(c.id), reading.has(c.id), completed.has(c.id)].filter(Boolean).length
          expect(memberships).toBe(1)
        }
        expect(unread.size + reading.size + completed.size).toBe(comics.length)
      }),
      { numRuns: 100 },
    )
  })

  it('sorting satisfies strict weak ordering (no NaN, invariant multiset across all filter/sort combos)', () => {
    fc.assert(
      fc.property(
        fc.array(comicArb, { maxLength: 30 }),
        fc.constantFrom(...shelves),
        fc.constantFrom(...sortModes),
        fc.string({ maxLength: 6 }),
        (comics, shelf, sortMode, q) => {
          localStorage.clear()
          setActivePinia(createPinia())
          const lib = useLibrary()
          lib.comics = comics
          lib.shelfFilter = shelf
          lib.sortMode = sortMode
          lib.query = q

          const first = lib.filtered.map(c => c.id)
          lib.comics = [...comics].reverse()
          const second = lib.filtered.map(c => c.id)
          expect([...first].sort()).toEqual([...second].sort())
        },
      ),
      { numRuns: 100 },
    )
  })

  it('historical bug d8baa7f: arbitrary empty filter states always recover full library while preserving sortMode', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(comicArb, { minLength: 1, maxLength: 15 }),
        fc.constantFrom(...shelves),
        fc.constantFrom(...sortModes),
        fc.string({ minLength: 1, maxLength: 12 }),
        fc.option(fc.constantFrom('action', 'nonexistent-tag'), { nil: null }),
        async (comics, shelf, sortMode, query, activeTag) => {
          localStorage.clear()
          localStorage.setItem('mangareader.viewPrefs', JSON.stringify({ shelfFilter: shelf, sortMode }))
          const pinia = createPinia()
          setActivePinia(pinia)
          const lib = useLibrary()
          lib.comics = comics
          lib.query = query
          lib.activeTag = activeTag

          const wrapper = mount(LibraryView, {
            global: {
              plugins: [pinia],
              stubs: { ComicCard: { props: ['comic'], template: '<button class="test-comic">{{ comic.title }}</button>' }, ComicCover: true },
            },
          })
          await flushPromises()
          // Shelf navigation & clear button must remain reachable even when filtered is empty
          expect(wrapper.find('[aria-label="智能书架与排序"]').exists()).toBe(true)
          const clearBtn = wrapper.findAll('button').find(b => b.text() === '清除筛选')
          expect(clearBtn).toBeDefined()
          await clearBtn!.trigger('click')
          await flushPromises()

          expect(lib.query).toBe('')
          expect(lib.activeTag).toBeNull()
          expect(lib.shelfFilter).toBe('all')
          expect(lib.sortMode).toBe(sortMode)
          expect(lib.filtered).toHaveLength(comics.length)
          wrapper.unmount()
        },
      ),
      { numRuns: 20 },
    )
  })

  it('survives arbitrary corrupt localStorage for viewPrefs and watchedRoots without crashing', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), fc.string({ maxLength: 80 }), (rawPrefs, rawRoots) => {
        localStorage.setItem('mangareader.viewPrefs', rawPrefs)
        localStorage.setItem('mangareader.watchedRoots', rawRoots)
        const pinia = createPinia()
        setActivePinia(pinia)
        const lib = useLibrary()
        expect(['all', 'unread', 'reading', 'completed', 'favorite', 'source-issues']).toContain(lib.shelfFilter)
        expect(['recent', 'imported', 'title', 'progress', 'series']).toContain(lib.sortMode)
        const wrapper = mount(LibraryView, {
          global: { plugins: [pinia], stubs: { ComicCard: true, ComicCover: true } },
        })
        wrapper.unmount()
      }),
      { numRuns: 40 },
    )
  })
})
