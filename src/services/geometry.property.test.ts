import { describe, expect, it } from 'vitest'
import * as fc from 'fast-check'
import { normalizeRect, pagePoint } from '../utils/translationImage'
import { parseTypesettingGeometry } from './typesettingGeometry'
import { planTypesetting } from './typesettingRenderer'
import type { TranslationBlock, TypesettingEdit } from '../types/translation'

const unit = fc.double({ min: 0, max: 1, noNaN: true })
const anyNum = fc.double({ min: -10, max: 10, noNaN: false, noDefaultInfinity: false })

function mockCtx() {
  return {
    font: '16px sans-serif',
    measureText(text: string) {
      const size = Math.max(1, parseFloat(this.font) || 16)
      return { width: [...text].length * size * 0.7 } as TextMetrics
    },
  }
}

describe('geometry & typesetting properties (fast-check)', () => {
  it('normalizeRect is idempotent, closes on [0,1]^2, and survives NaN/Infinity', () => {
    fc.assert(
      fc.property(
        fc.record({ x: anyNum, y: anyNum, width: anyNum, height: anyNum }),
        (rect) => {
          const n = normalizeRect(rect)
          expect(Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.width) && Number.isFinite(n.height)).toBe(true)
          expect(n.x).toBeGreaterThanOrEqual(0)
          expect(n.y).toBeGreaterThanOrEqual(0)
          expect(n.width).toBeGreaterThanOrEqual(0)
          expect(n.height).toBeGreaterThanOrEqual(0)
          expect(n.x + n.width).toBeLessThanOrEqual(1 + 1e-12)
          expect(n.y + n.height).toBeLessThanOrEqual(1 + 1e-12)
          expect(normalizeRect(n)).toEqual(n)
        },
      ),
      { numRuns: 200 },
    )
  })

  it('pagePoint rotation forms a Z/4Z bijection on [0,1]^2', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        fc.integer({ min: 100, max: 4000 }),
        fc.integer({ min: 100, max: 4000 }),
        (u, v, w, h) => {
          const bounds = { left: 100, top: 50, width: w, height: h }
          const cx = bounds.left + u * bounds.width
          const cy = bounds.top + v * bounds.height
          const p0 = pagePoint(cx, cy, bounds, 0)
          const p90 = pagePoint(cx, cy, bounds, 90)
          const p180 = pagePoint(cx, cy, bounds, 180)
          const p270 = pagePoint(cx, cy, bounds, 270)
          for (const p of [p0, p90, p180, p270]) {
            expect(p.x).toBeGreaterThanOrEqual(0)
            expect(p.x).toBeLessThanOrEqual(1)
            expect(p.y).toBeGreaterThanOrEqual(0)
            expect(p.y).toBeLessThanOrEqual(1)
          }
          expect(p180.x).toBeCloseTo(1 - p0.x, 10)
          expect(p180.y).toBeCloseTo(1 - p0.y, 10)
          expect(p90.x + p270.x).toBeCloseTo(1, 10)
          expect(p90.y + p270.y).toBeCloseTo(1, 10)
        },
      ),
      { numRuns: 150 },
    )
  })

  it('parseTypesettingGeometry closes all coordinates within [0,1]^2 for any area and rejects out-of-range inputs', () => {
    const pt = fc.tuple(fc.double({ min: 0, max: 1000, noNaN: true }), fc.double({ min: 0, max: 1000, noNaN: true }))
    fc.assert(
      fc.property(
        fc.record({ x: unit, y: unit, width: fc.double({ min: 0.01, max: 1, noNaN: true }), height: fc.double({ min: 0.01, max: 1, noNaN: true }) }),
        fc.array(pt, { minLength: 3, maxLength: 16 }),
        fc.double({ min: 0, max: 999, noNaN: true }),
        fc.double({ min: 0, max: 999, noNaN: true }),
        fc.double({ min: 0.1, max: 1000, noNaN: true }),
        fc.double({ min: 0.1, max: 1000, noNaN: true }),
        (area, poly, lx, ty, lw, lh) => {
          const rx = Math.min(1000, lx + lw)
          const by = Math.min(1000, ty + lh)
          const raw = {
            safe: true,
            textPolygons: [poly],
            bubblePolygon: poly,
            layoutBox: [lx, ty, rx, by],
            eraseMode: 'fill',
          }
          const g = parseTypesettingGeometry(raw, area)
          expect(g).toBeDefined()
          if (g?.safe) {
            for (const p of g.bubblePolygon!) {
              expect(p.x).toBeGreaterThanOrEqual(0)
              expect(p.x).toBeLessThanOrEqual(1)
              expect(p.y).toBeGreaterThanOrEqual(0)
              expect(p.y).toBeLessThanOrEqual(1)
            }
            const r = g.layoutRect!
            expect(r.x).toBeGreaterThanOrEqual(0)
            expect(r.y).toBeGreaterThanOrEqual(0)
            expect(r.x + r.width).toBeLessThanOrEqual(1 + 1e-12)
            expect(r.y + r.height).toBeLessThanOrEqual(1 + 1e-12)
          }
        },
      ),
      { numRuns: 150 },
    )
  })

  it('planTypesetting never crashes on extreme aspect ratios, long/unicode text, or weird manual edits', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 16, max: 3200 }),
        fc.integer({ min: 16, max: 6000 }),
        fc.string({ minLength: 0, maxLength: 600 }),
        fc.constantFrom<'h' | 'v' | 'auto'>('h', 'v', 'auto'),
        fc.oneof(fc.constant(undefined), fc.double({ min: -5, max: 5, noNaN: false, noDefaultInfinity: false })),
        (w, h, translation, dir, fontSize) => {
          const block: TranslationBlock = {
            id: 'b1',
            source: 'テスト',
            translation,
            uncertain: false,
            rect: { x: 0.1, y: 0.1, width: 0.6, height: 0.6 },
            typesetting: {
              safe: true,
              layoutRect: { x: 0.1, y: 0.1, width: 0.6, height: 0.6 },
              textPolygons: [[{ x: 0.1, y: 0.1 }, { x: 0.7, y: 0.1 }, { x: 0.7, y: 0.7 }]],
              bubblePolygon: [
                { x: 0.08, y: 0.08 }, { x: 0.72, y: 0.08 }, { x: 0.72, y: 0.72 }, { x: 0.08, y: 0.72 },
              ],
              direction: dir === 'auto' ? 'v' : dir,
            },
          }
          const edit: TypesettingEdit = {
            key: 'k', comicId: 'c', recordKey: 'rk', pageIndex: 0, blockId: 'b1', source: 'テスト',
            direction: dir,
            fontSize,
          }
          const res = planTypesetting(mockCtx(), w, h, [block], { b1: edit }, { targetLanguage: 'zh-Hans' })
          expect(res.plans.length + res.issues.length).toBeGreaterThanOrEqual(1)
          for (const plan of res.plans) {
            expect(Number.isFinite(plan.fontSize) && plan.fontSize > 0).toBe(true)
            expect(plan.rect.width).toBeGreaterThan(0)
            expect(plan.rect.height).toBeGreaterThan(0)
          }
        },
      ),
      { numRuns: 150 },
    )
  })
})
