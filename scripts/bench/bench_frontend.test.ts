import { describe, it } from 'vitest'
import JSZip from 'jszip'
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { planTypesetting } from '../../src/services/typesettingRenderer'
import { unsharpMask } from '../../src/utils/sharpenCore'
import { openArchiveIndex } from '../../src/services/archiveCore'
import { clearAllTranslations, saveTranslationCache } from '../../src/services/translationCache'
import type { TranslationBlock, TranslationPoint, TranslationRecord } from '../../src/types/translation'

function p95(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95))] ?? 0
}
function mean(values: number[]) {
  return values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)
}
function ovalPolygon(cx: number, cy: number, rx: number, ry: number, steps = 16): TranslationPoint[] {
  return Array.from({ length: steps }, (_, i) => {
    const a = (i / steps) * Math.PI * 2
    return { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) }
  })
}
function mockCtx() {
  return { font: '', measureText(text: string) { return { width: [...text].length * parseFloat(this.font) * 0.7 } as TextMetrics } }
}

describe('Bench C: frontend hot paths', () => {
  it('measures C1 planTypesetting, C2 unsharpMask, C3 archiveCore, C4 translationCache', async () => {
    // C1: 20 blocks x 16-vertex polygon, 10 runs
    const blocks: TranslationBlock[] = Array.from({ length: 20 }, (_, i) => {
      const col = i % 4, row = Math.floor(i / 4)
      const cx = 0.125 + col * 0.25, cy = 0.1 + row * 0.2
      return {
        id: `b${i}`,
        source: `原文台詞${i}`,
        translation: `这是一段用于基准测试的漫画对白译文，编号为第 ${i + 1} 句！`,
        rect: { x: cx - 0.08, y: cy - 0.06, width: 0.16, height: 0.12 },
        uncertain: false,
        typesetting: {
          safe: true,
          textPolygons: [[{ x: cx - 0.04, y: cy - 0.04 }, { x: cx + 0.04, y: cy - 0.04 }, { x: cx + 0.04, y: cy + 0.04 }]],
          bubblePolygon: ovalPolygon(cx, cy, 0.09, 0.075, 16),
          layoutRect: { x: cx - 0.05, y: cy - 0.04, width: 0.10, height: 0.08 },
          direction: i % 2 === 0 ? 'v' : 'h',
        },
      }
    })
    const ctx = mockCtx()
    const c1Times: number[] = []
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now()
      planTypesetting(ctx, 1600, 2400, blocks, {}, { targetLanguage: 'zh-Hans' })
      c1Times.push(performance.now() - t0)
    }

    // C2: unsharpMask 1600x2400 (5 runs)
    const w = 1600, h = 2400
    const raw = new Uint8ClampedArray(w * h * 4)
    for (let i = 0; i < raw.length; i += 4) {
      raw[i] = (i * 13) & 255
      raw[i + 1] = (i * 7) & 255
      raw[i + 2] = (i * 3) & 255
      raw[i + 3] = 255
    }
    const imgData = { width: w, height: h, data: raw } as unknown as ImageData
    const origImageData = globalThis.ImageData
    if (typeof globalThis.ImageData === 'undefined') {
      ;(globalThis as any).ImageData = class { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} }
    }
    const c2Times: number[] = []
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now()
      unsharpMask(imgData, { radius: 1, strength: 1.5, threshold: 10 })
      c2Times.push(performance.now() - t0)
    }
    if (origImageData) (globalThis as any).ImageData = origImageData

    // C3: openArchiveIndex + read 75 real pages from testdata
    const testDir = path.resolve(process.cwd(), 'testdata', '蓝锁 第001话')
    const zip = new JSZip()
    const jpgs = fs.readdirSync(testDir).filter(n => n.endsWith('.jpg')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    for (const name of jpgs) zip.file(name, fs.readFileSync(path.join(testDir, name)))
    const zipBuf = await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' })
    const c3OpenT0 = performance.now()
    const index = await openArchiveIndex(zipBuf, 'bluelock-001.cbz')
    const c3OpenMs = performance.now() - c3OpenT0
    const c3PageTimes: number[] = []
    for (let i = 0; i < index.pages.length; i++) {
      const t0 = performance.now()
      await index.read(i)
      c3PageTimes.push(performance.now() - t0)
    }
    index.close()

    // C4: 50 incremental saveTranslationCache writes with 10 blocks + 24KB inpaintPatch each
    await clearAllTranslations()
    const fakePatch = 'data:image/jpeg;base64,' + 'A'.repeat(24_000)
    const bigBlocks: TranslationBlock[] = Array.from({ length: 10 }, (_, k) => ({
      id: `b${k + 1}`,
      source: `原文${k}`,
      translation: `译文${k}`,
      uncertain: false,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      typesetting: {
        safe: true,
        eraseMode: 'inpaint',
        inpaintPatch: fakePatch,
        patchRect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
        bubblePolygon: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.1 }, { x: 0.3, y: 0.3 }],
        textPolygons: [[{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.1 }, { x: 0.3, y: 0.3 }]],
        layoutRect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      },
    }))
    const c4Times: number[] = []
    for (let i = 0; i < 50; i++) {
      const rec: TranslationRecord = { key: `bench-c4:${i}`, comicId: 'bench-c4', pageIndex: i, blocks: bigBlocks, complete: true, updatedAt: i }
      const t0 = performance.now()
      await saveTranslationCache(rec)
      c4Times.push(performance.now() - t0)
    }
    await clearAllTranslations()

    console.log(`BENCH_C1 planTypesetting (20 blocks x10): mean=${mean(c1Times).toFixed(2)}ms p95=${p95(c1Times).toFixed(2)}ms`)
    console.log(`BENCH_C2 unsharpMask (1600x2400 x3): mean=${mean(c2Times).toFixed(2)}ms p95=${p95(c2Times).toFixed(2)}ms`)
    console.log(`BENCH_C3 archiveCore (${jpgs.length} real pages): open=${c3OpenMs.toFixed(2)}ms read_mean=${mean(c3PageTimes).toFixed(2)}ms read_p95=${p95(c3PageTimes).toFixed(2)}ms total_read=${c3PageTimes.reduce((a,b)=>a+b,0).toFixed(2)}ms`)
    console.log(`BENCH_C4 saveTranslationCache (50x 10 blocks w/ 24KB patch): mean=${mean(c4Times).toFixed(2)}ms p95=${p95(c4Times).toFixed(2)}ms total=${c4Times.reduce((a,b)=>a+b,0).toFixed(2)}ms`)
  }, 60_000)
})
