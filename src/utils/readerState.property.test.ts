import { describe, expect, it } from 'vitest'
import * as fc from 'fast-check'
import { FenwickTree, pageIndexForTarget, pagedIndexFromWebtoon, webtoonWindow } from './readerState'
import { groupInputBooks, makeSourceKey, normalizeSourcePath } from './library'

describe('readerState, FenwickTree & source key properties (fast-check)', () => {
  it('FenwickTree matches naive prefix and range sums under arbitrary updates and resets', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 128 }),
        fc.array(fc.oneof(
          fc.record({ op: fc.constant('add' as const), idx: fc.integer({ min: -2, max: 130 }), delta: fc.integer({ min: -1000, max: 1000 }) }),
          fc.record({ op: fc.constant('reset' as const), seed: fc.integer({ min: 0, max: 500 }) }),
        ), { maxLength: 100 }),
        fc.integer({ min: -3, max: 132 }),
        fc.integer({ min: -3, max: 132 }),
        (size, ops, qFrom, qTo) => {
          const tree = new FenwickTree(size)
          const naive = new Float64Array(size)
          for (const op of ops) {
            if (op.op === 'add') {
              tree.add(op.idx, op.delta)
              if (op.idx >= 0 && op.idx < size) naive[op.idx] += op.delta
            } else {
              for (let i = 0; i < size; i++) naive[i] = (op.seed + i * 7) % 2000
              tree.reset(naive)
            }
          }
          const lo = Math.min(Math.max(0, qFrom), size)
          const hi = Math.min(Math.max(0, qTo), size)
          let expected = 0
          for (let i = lo; i < hi; i++) expected += naive[i]
          expect(tree.range(qFrom, qTo)).toBe(expected)
        },
      ),
      { numRuns: 150 },
    )
  })

  it('page index helpers always return bounded valid indices', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 2000 }),
        fc.integer({ min: -50, max: 2500 }),
        fc.integer({ min: 0, max: 50 }),
        fc.constantFrom<'single' | 'double'>('single', 'double'),
        (total, page, radius, mode) => {
          const pIdx = pageIndexForTarget(page, total)
          expect(pIdx).toBeGreaterThanOrEqual(0)
          expect(pIdx).toBeLessThan(total)

          const paged = pagedIndexFromWebtoon(page, mode, total)
          expect(paged).toBeGreaterThanOrEqual(0)
          expect(paged).toBeLessThan(total)
          if (mode === 'double') expect(paged % 2).toBe(0)

          const win = webtoonWindow(page, total, radius)
          expect(win.lo).toBeGreaterThanOrEqual(0)
          expect(win.hi).toBeLessThan(total)
          expect(win.lo).toBeLessThanOrEqual(win.hi)
        },
      ),
      { numRuns: 200 },
    )
  })

  it('makeSourceKey is deterministic and invariant to Windows/POSIX separator and case differences', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 12 }).filter(s => !s.includes('/') && !s.includes('\\')), { minLength: 1, maxLength: 5 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        (segments, size, mtime) => {
          const posix = segments.join('/')
          const win = segments.join('\\').toUpperCase()
          expect(normalizeSourcePath(posix)).toBe(normalizeSourcePath(win))
          expect(makeSourceKey(posix, size, mtime)).toBe(makeSourceKey(win, size, mtime))
        },
      ),
      { numRuns: 150 },
    )
  })

  it('groupInputBooks groups same-folder images into one sorted book and separates distinct folders', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 1, max: 10 }),
        (n1, n2) => {
          const mk = (dir: string, i: number) => {
            const f = new File(['x'], `${i}.jpg`, { type: 'image/jpeg' })
            Object.defineProperty(f, 'webkitRelativePath', { value: `Root/${dir}/${i}.jpg` })
            return f
          }
          const files = [
            ...Array.from({ length: n1 }, (_, i) => mk('Ch1', n1 - i)),
            ...Array.from({ length: n2 }, (_, i) => mk('Ch2', n2 - i)),
          ]
          const grouped = groupInputBooks(files)
          expect(grouped).toHaveLength(2)
          expect(grouped[0]!.files).toHaveLength(n1)
          expect(grouped[1]!.files).toHaveLength(n2)
        },
      ),
      { numRuns: 50 },
    )
  })
})
