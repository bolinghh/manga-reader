import { describe, it, expect } from 'vitest'
import JSZip from 'jszip'
import { ZipStream } from './zipStream'
import { CJK_H2V, compactSpecialSymbols, planTypesetting, wrapDialogue, wrapDialogueVertical } from './typesettingRenderer'
import { parseTypesettingGeometry, mergeTypesettingGeometry } from './typesettingGeometry'
import type { TranslationBlock, TranslationPoint, TypesettingEdit } from '../types/translation'
const block: TranslationBlock = { id: 'b1', source: 'Hello', translation: '你好世界', rect: { x: .2, y: .2, width: .3, height: .3 }, uncertain: false, typesetting: { safe: true, layoutRect: { x: .2, y: .2, width: .3, height: .3 }, textPolygons: [[{ x: .2, y: .2 }, { x: .5, y: .2 }, { x: .5, y: .5 }]], bubblePolygon: [{ x: .1, y: .1 }, { x: .6, y: .1 }, { x: .6, y: .6 }] } }
function context() { return { font: '', measureText(text: string) { return { width: [...text].length * parseFloat(this.font) * .7 } as TextMetrics } } }
function ovalPolygon(cx: number, cy: number, rx: number, ry: number, steps = 16): TranslationPoint[] {
  return Array.from({ length: steps }, (_, i) => {
    const a = (i / steps) * Math.PI * 2
    return { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) }
  })
}

describe('typesetting safety and layout', () => {
  it('never erases unsupported backgrounds or overflowing translations', () => {
    const value = planTypesetting(context(), 1000, 1500, [{ ...block, typesetting: { safe: false, reason: '彩色背景' } }, { ...block, id: 'b2', translation: '长'.repeat(6000) }])
    expect(value.plans).toHaveLength(0); expect(value.issues.map(issue => issue.blockId)).toEqual(['b1', 'b2'])
  })
  it('fits CJK and English without dropping any characters', () => {
    const text = 'Hello world 你好！'
    expect(wrapDialogue(text, 5, value => value.length).join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''))
    const value = planTypesetting(context(), 1000, 1500, [block]); expect(value.plans).toHaveLength(1); expect(value.plans[0]!.lines.join('')).toBe(block.translation)
  })
  it('allows explicit manual white erasure and respects skipped regions', () => {
    const edits = { b1: { eraseRect: block.rect, layoutRect: block.rect, translation: '校正译文' } as TypesettingEdit }
    expect(planTypesetting(context(), 1000, 1500, [{ ...block, typesetting: undefined }], edits).plans[0]!.lines.join('')).toBe('校正译文')
    edits.b1.skip = true; expect(planTypesetting(context(), 1000, 1500, [block], edits).plans).toHaveLength(0)
  })
  it('maps cropped OCR geometry into normalized page coordinates and rejects invalid contours', () => {
    const raw = { safe: true, textPolygons: [[[0, 0], [1000, 0], [1000, 1000]]], bubblePolygon: [[0, 0], [1000, 0], [1000, 1000]], layoutBox: [0, 0, 1000, 1000] }
    expect(parseTypesettingGeometry(raw, { x: .2, y: .3, width: .4, height: .5 })!.layoutRect).toEqual({ x: .2, y: .3, width: .4, height: .5 })
    expect(parseTypesettingGeometry({ ...raw, bubblePolygon: [[0, 0], [1001, 0], [1000, 1000]] }, { x: 0, y: 0, width: 1, height: 1 })!.safe).toBe(false)
  })
  it('validates extended colors, direction, angle and inpaint patches', () => {
    const base = { safe: true, textPolygons: [[[100, 100], [300, 100], [300, 300]]], bubblePolygon: [[50, 50], [400, 50], [400, 400]], layoutBox: [100, 100, 300, 300], bgColor: '#FFEDBC', fgColor: '#112233', strokeColor: '#FFFFFF', direction: 'v', angle: 12.5, eraseMode: 'inpaint', inpaintPatch: 'data:image/jpeg;base64,AAAA', patchBox: [100, 100, 300, 300] }
    const parsed = parseTypesettingGeometry(base, { x: .1, y: .2, width: .5, height: .5 })!
    expect(parsed.safe).toBe(true)
    expect(parsed.bgColor).toBe('#ffedbc')
    expect(parsed.fgColor).toBe('#112233')
    expect(parsed.strokeColor).toBe('#ffffff')
    expect(parsed.direction).toBe('v')
    expect(parsed.angle).toBe(12.5)
    expect(parsed.patchRect!.x).toBeCloseTo(.15)
    expect(parsed.patchRect!.y).toBeCloseTo(.25)
    expect(parsed.patchRect!.width).toBeCloseTo(.1)
    expect(parsed.patchRect!.height).toBeCloseTo(.1)
    expect(parseTypesettingGeometry({ ...base, inpaintPatch: 'data:image/jpeg;base64,' + 'A'.repeat(40_005) }, { x: 0, y: 0, width: 1, height: 1 })!.safe).toBe(false)
    expect(parseTypesettingGeometry({ ...base, inpaintPatch: 'https://evil.test/a.jpg' }, { x: 0, y: 0, width: 1, height: 1 })!.safe).toBe(false)
  })
  it('adds geometry only when original text and position identify one matching region', () => {
    const old = { ...block, typesetting: undefined }
    expect(mergeTypesettingGeometry([old], [block])[0]!.translation).toBe(block.translation)
    expect(mergeTypesettingGeometry([old], [{ ...block, source: 'different' }])[0]!.typesetting!.safe).toBe(false)
    expect(mergeTypesettingGeometry([old], [block, { ...block, id: 'duplicate' }])[0]!.typesetting!.safe).toBe(false)
  })
  it('maps vertical CJK punctuation and wraps columns in vertical mode', () => {
    expect(CJK_H2V['「']).toBe('﹁')
    expect(CJK_H2V['！']).toBe('︕')
    expect(compactSpecialSymbols('等等...怎么了..')).toBe('等等…怎么了…')
    const cols = wrapDialogueVertical('「你好！」世界...', 60, 20)
    expect(cols).toEqual(['﹁你', '好︕﹂', '世界⋮'])
  })
  it('plans vertical CJK layout for vertical bubbles and honors manual direction override', () => {
    const vBlock: TranslationBlock = {
      ...block,
      translation: '今天天气真不错啊！',
      typesetting: { ...block.typesetting!, direction: 'v', bgColor: '#181818', fgColor: '#ffffff' },
    }
    const autoPlan = planTypesetting(context(), 1000, 1500, [vBlock], {}, { targetLanguage: 'zh-Hans' }).plans[0]!
    expect(autoPlan.vertical).toBe(true)
    expect(autoPlan.bgColor).toBe('#181818')
    expect(autoPlan.fgColor).toBe('#ffffff')

    const enPlan = planTypesetting(context(), 1000, 1500, [vBlock], {}, { targetLanguage: 'en' }).plans[0]!
    expect(enPlan.vertical).toBe(false)

    const forcedH = planTypesetting(context(), 1000, 1500, [vBlock], { b1: { direction: 'h' } as TypesettingEdit }, { targetLanguage: 'zh-Hans' }).plans[0]!
    expect(forcedH.vertical).toBe(false)
  })
  it('uses bubblePolygon contour spans to fit text larger than cramped inscribed layoutRect', () => {
    const oval = ovalPolygon(0.5, 0.5, 0.25, 0.30, 16)
    const crampedBlock: TranslationBlock = {
      ...block,
      translation: '这是一段需要较宽气泡才能放下的对话内容测试文本！',
      rect: { x: 0.25, y: 0.2, width: 0.5, height: 0.6 },
      typesetting: {
        safe: true,
        textPolygons: [[{ x: 0.45, y: 0.45 }, { x: 0.55, y: 0.45 }, { x: 0.55, y: 0.55 }]],
        bubblePolygon: oval,
        layoutRect: { x: 0.44, y: 0.44, width: 0.12, height: 0.12 },
      },
    }
    const contourPlan = planTypesetting(context(), 1000, 1500, [crampedBlock], {}, { targetLanguage: 'zh-Hans' }).plans[0]!
    expect(contourPlan.contourFitted).toBe(true)
    expect(contourPlan.slots?.length).toBeGreaterThan(0)
    expect(contourPlan.fontSize).toBeGreaterThan(15)
  })
})
describe('streamed CBZ', () => {
  it('produces a valid ZIP with CRCs, original page order, and an unprocessed report', async () => {
    const chunks: Uint8Array[] = []
    const zip = new ZipStream(async bytes => { chunks.push(bytes) })
    await zip.add('00001.png', new Uint8Array([1, 2, 3])); await zip.add('00002.png', new Uint8Array([4, 5])); await zip.add('unprocessed.json', new TextEncoder().encode('{"issues":[]}')); await zip.finish()
    const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0), bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
    const result = await JSZip.loadAsync(bytes, { checkCRC32: true })
    expect(Object.keys(result.files)).toEqual(['00001.png', '00002.png', 'unprocessed.json']); expect(await result.file('00002.png')!.async('uint8array')).toEqual(new Uint8Array([4, 5]))
  })
})
