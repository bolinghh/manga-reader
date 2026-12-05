import type { TranslationBlock, TranslationPoint, TranslationRect, TypesettingEdit } from '../types/translation'
import { normalizeRect } from '../utils/translationImage'

export interface TypesettingIssue { blockId: string; reason: string }
export interface TypesettingSlot { x: number; y: number; text: string }
export interface TypesettingPlan {
  block: TranslationBlock
  rect: TranslationRect
  fontSize: number
  lines: string[]
  vertical: boolean
  angle: number
  bgColor: string
  fgColor: string
  strokeColor?: string
  strokeWidth?: number
  fontFamily: string
  fontWeight: 'normal' | 'bold'
  lineHeight: number
  eraseRect?: TranslationRect
  slots?: TypesettingSlot[]
  contourFitted?: boolean
}
export interface TypesettingOptions { targetLanguage?: string; defaultFontFamily?: string }

export const TYPESETTING_FONTS = [
  { key: 'default', label: '思源黑体（内置）', css: '"MangaReader Dialogue", "Noto Sans SC", "Microsoft YaHei", sans-serif' },
  { key: 'hei', label: '现代黑体', css: '"Microsoft YaHei", "PingFang SC", "MangaReader Dialogue", sans-serif' },
  { key: 'song', label: '旁白宋体', css: '"SimSun", "Songti SC", "Noto Serif CJK SC", "MangaReader Dialogue", serif' },
  { key: 'kai', label: '手写楷体', css: '"KaiTi", "Kaiti SC", "STKaiti", "MangaReader Dialogue", serif' },
  { key: 'round', label: '可爱圆体', css: '"YouYuan", "STYuanti", "Microsoft YaHei UI", "MangaReader Dialogue", sans-serif' },
] as const

export function resolveTypesettingFont(fontKey: string | undefined, weight: 'normal' | 'bold', size: number) {
  const family = TYPESETTING_FONTS.find(item => item.key === fontKey)?.css || TYPESETTING_FONTS[0].css
  return `${weight === 'bold' ? '700 ' : ''}${size}px ${family}`
}

function autoContrastStroke(fgColor: string) {
  const hex = fgColor.replace('#', '')
  if (hex.length !== 6) return '#ffffff'
  const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16)
  const luma = 0.299 * r + 0.587 * g + 0.114 * b
  return luma < 128 ? '#ffffff' : '#000000'
}

export const CJK_H2V: Record<string, string> = {
  '‥': '︰', '—': '︱', '―': '|', '–': '︲', '_': '︴',
  '(': '︵', ')': '︶', '（': '︵', '）': '︶',
  '{': '︷', '}': '︸', '〔': '︹', '〕': '︺',
  '【': '︻', '】': '︼', '《': '︽', '》': '︾',
  '〈': '︿', '〉': '﹀', '⟨': '︿', '⟩': '﹀',
  '「': '﹁', '」': '﹂', '『': '﹃', '』': '﹄',
  '[': '﹇', ']': '﹈', '…': '⋮', '⋯': '︙',
  '“': '﹁', '”': '﹂', '‘': '﹁', '’': '﹂',
  '~': '︴', '〜': '︴', '～': '︴', '〰': '︴',
  '!': '︕', '！': '︕', '?': '︖', '？': '︖',
  '.': '︒', '。': '︒', ';': '︔', '；': '︔',
  ':': '︓', '：': '︓', ',': '︐', '，': '︐',
  '-': '︲', '−': '︲', '・': '·',
}

export const ROTATED_VERTICAL_CHARS = new Set(['ー', '―', '-', '−', '~'])

const CLOSING_VERTICAL_PUNCT = new Set(['︶', '︸', '︺', '︼', '︾', '﹀', '﹂', '﹄', '﹈', '︒', '︐', '︕', '︖', '︔', '︓', '⋮', '︙'])

export function compactSpecialSymbols(text: string) {
  return text.replace(/\.\.\./g, '…').replace(/\.\./g, '…')
}

export function mapVerticalChar(ch: string) {
  return CJK_H2V[ch] ?? ch
}

export function shouldRenderVertical(block: TranslationBlock, edit?: TypesettingEdit, targetLanguage?: string) {
  if (edit?.direction === 'v') return true
  if (edit?.direction === 'h') return false
  if (block.typesetting?.direction !== 'v') return false
  if (targetLanguage) return ['zh-Hans', 'zh-Hant', 'ja'].includes(targetLanguage)
  const text = (edit?.translation ?? block.translation).replace(/\s+/g, '')
  if (!text) return false
  const chars = [...text]
  const cjkCount = chars.filter(ch => /[\u3040-\u30ff\u3400-\u9fff]/.test(ch)).length
  return cjkCount / chars.length >= 0.4
}

let fontReady: Promise<void> | undefined
export function loadDialogueFont() {
  return fontReady ||= document.fonts.load('24px "MangaReader Dialogue"').then(faces => {
    if (!faces.length) throw new Error('嵌字字体未能加载，请重新打开漫画。')
  }).catch(error => { fontReady = undefined; throw error })
}

export function wrapDialogue(text: string, width: number, measure: (value: string) => number) {
  const lines: string[] = []
  for (const paragraph of text.replace(/\r/g, '').split('\n')) {
    let line = ''
    for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(paragraph)) {
      if (line && measure(line + segment) <= width) { line += segment; continue }
      if (line) { lines.push(line.trimEnd()); line = '' }
      for (const char of [...segment]) {
        if (line && measure(line + char) > width) { lines.push(line.trimEnd()); line = '' }
        if (line || char.trim()) line += char
      }
    }
    lines.push(line.trimEnd())
  }
  return lines
}

export function wrapDialogueVertical(text: string, maxColHeights: number | number[], charStep: number): string[] | null {
  if (charStep <= 0) return null
  const getHeight = (colIdx: number) => Array.isArray(maxColHeights) ? maxColHeights[colIdx] : maxColHeights
  const columns: string[] = []
  let colIdx = 0

  for (const paragraph of compactSpecialSymbols(text).replace(/\r/g, '').split('\n')) {
    const chars = [...paragraph].filter(ch => ch !== ' ' && ch !== '\t').map(mapVerticalChar)
    if (!chars.length) {
      if (getHeight(colIdx) === undefined) return null
      columns.push('')
      colIdx++
      continue
    }
    let idx = 0
    while (idx < chars.length) {
      const colHeight = getHeight(colIdx)
      if (colHeight === undefined || colHeight < charStep) return null
      const cap = Math.max(1, Math.floor(colHeight / charStep))
      let take = Math.min(cap, chars.length - idx)
      if (idx + take < chars.length && CLOSING_VERTICAL_PUNCT.has(chars[idx + take]!) && take > 1) {
        const nextHeight = getHeight(colIdx + 1)
        if (nextHeight !== undefined && nextHeight >= charStep * 2) take--
      }
      columns.push(chars.slice(idx, idx + take).join(''))
      idx += take
      colIdx++
    }
  }
  return columns
}

function widestHorizontalInterval(poly: TranslationPoint[], y: number) {
  const xs: number[] = []
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j]!, b = poly[i]!
    if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) {
      xs.push(a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y))
    }
  }
  if (xs.length < 2) return null
  xs.sort((a, b) => a - b)
  let best: { left: number; right: number } | null = null
  for (let i = 0; i + 1 < xs.length; i += 2) {
    const left = xs[i]!, right = xs[i + 1]!
    if (!best || right - left > best.right - best.left) best = { left, right }
  }
  return best
}

export function polygonHorizontalSpan(poly: TranslationPoint[], yTop: number, yBottom: number, padding = 0) {
  const top = widestHorizontalInterval(poly, yTop)
  const mid = widestHorizontalInterval(poly, (yTop + yBottom) / 2)
  const bot = widestHorizontalInterval(poly, yBottom)
  if (!top || !mid || !bot) return null
  const left = Math.max(top.left, mid.left, bot.left) + padding
  const right = Math.min(top.right, mid.right, bot.right) - padding
  return right > left ? { left, right, width: right - left } : null
}

function widestVerticalInterval(poly: TranslationPoint[], x: number) {
  const ys: number[] = []
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j]!, b = poly[i]!
    if ((a.x <= x && b.x > x) || (b.x <= x && a.x > x)) {
      ys.push(a.y + (x - a.x) * (b.y - a.y) / (b.x - a.x))
    }
  }
  if (ys.length < 2) return null
  ys.sort((a, b) => a - b)
  let best: { top: number; bottom: number } | null = null
  for (let i = 0; i + 1 < ys.length; i += 2) {
    const top = ys[i]!, bottom = ys[i + 1]!
    if (!best || bottom - top > best.bottom - best.top) best = { top, bottom }
  }
  return best
}

export function polygonVerticalSpan(poly: TranslationPoint[], xLeft: number, xRight: number, padding = 0) {
  const left = widestVerticalInterval(poly, xLeft)
  const mid = widestVerticalInterval(poly, (xLeft + xRight) / 2)
  const right = widestVerticalInterval(poly, xRight)
  if (!left || !mid || !right) return null
  const top = Math.max(left.top, mid.top, right.top) + padding
  const bottom = Math.min(left.bottom, mid.bottom, right.bottom) - padding
  return bottom > top ? { top, bottom, height: bottom - top } : null
}

function wrapHorizontalToWidths(text: string, widths: number[], measure: (value: string) => number): string[] | null {
  const lines: string[] = []
  let lineIdx = 0
  for (const paragraph of text.replace(/\r/g, '').split('\n')) {
    let line = ''
    let maxW = widths[lineIdx]
    if (maxW === undefined) return null
    for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(paragraph)) {
      if (line && measure(line + segment) <= maxW) { line += segment; continue }
      if (line) {
        lines.push(line.trimEnd()); line = ''; lineIdx++; maxW = widths[lineIdx]
        if (maxW === undefined) return null
      }
      for (const char of [...segment]) {
        if (line && measure(line + char) > maxW) {
          lines.push(line.trimEnd()); line = ''; lineIdx++; maxW = widths[lineIdx]
          if (maxW === undefined) return null
        }
        if (!line && !char.trim()) continue
        if (measure(line + char) > maxW) return null
        line += char
      }
    }
    lines.push(line.trimEnd())
    lineIdx++
  }
  return lines.length <= widths.length ? lines : null
}

function attemptContourLayout(
  ctx: Pick<CanvasRenderingContext2D, 'font' | 'measureText'>,
  polyPx: TranslationPoint[],
  centerPx: { x: number; y: number },
  text: string,
  size: number,
  vertical: boolean,
  pageWidth: number,
  pageHeight: number,
  fontKey?: string,
  fontWeight: 'normal' | 'bold' = 'normal',
  lineHeight = 1.25,
): { rect: TranslationRect; lines: string[]; slots: TypesettingSlot[] } | null {
  const minX = Math.min(...polyPx.map(p => p.x)), maxX = Math.max(...polyPx.map(p => p.x))
  const minY = Math.min(...polyPx.map(p => p.y)), maxY = Math.max(...polyPx.map(p => p.y))

  if (vertical) {
    const colAdvance = size * lineHeight
    const charStep = size * 1.08
    const pad = Math.max(2, pageHeight * 0.0025)
    const maxCols = Math.min(20, Math.floor((maxX - minX) / colAdvance))
    for (let k = 1; k <= maxCols; k++) {
      const rightEdge = centerPx.x + (k * colAdvance) / 2
      const spans: { x: number; top: number; bottom: number; height: number }[] = []
      let valid = true
      for (let i = 0; i < k; i++) {
        const colLeft = rightEdge - (i + 1) * colAdvance + (colAdvance - size) / 2
        const span = polygonVerticalSpan(polyPx, colLeft, colLeft + size, pad)
        if (!span || span.height < charStep) { valid = false; break }
        spans.push({ x: colLeft + size / 2, ...span })
      }
      if (!valid) continue
      const cols = wrapDialogueVertical(text, spans.map(s => s.height), charStep)
      if (!cols || cols.length > k) continue
      const startCol = Math.floor((k - cols.length) / 2)
      const slots = cols.map((colText, idx) => {
        const span = spans[startCol + idx]!
        const colH = [...colText].length * charStep
        const y = span.top + (span.height - colH) / 2 + charStep / 2
        return { x: span.x, y, text: colText }
      })
      const x1 = Math.min(...slots.map(s => s.x - size / 2))
      const x2 = Math.max(...slots.map(s => s.x + size / 2))
      const y1 = Math.min(...slots.map((_, idx) => spans[startCol + idx]!.top))
      const y2 = Math.max(...slots.map((_, idx) => spans[startCol + idx]!.bottom))
      return {
        lines: cols,
        slots,
        rect: normalizeRect({ x: x1 / pageWidth, y: y1 / pageHeight, width: (x2 - x1) / pageWidth, height: (y2 - y1) / pageHeight }),
      }
    }
    return null
  }

  ctx.font = resolveTypesettingFont(fontKey, fontWeight, size)
  const leading = size * lineHeight
  const pad = Math.max(2, pageWidth * 0.0025)
  const maxLines = Math.min(24, Math.floor((maxY - minY) / leading))
  for (let k = 1; k <= maxLines; k++) {
    const top0 = centerPx.y - (k * leading) / 2
    const spans: { left: number; right: number; width: number; y: number }[] = []
    let valid = true
    for (let i = 0; i < k; i++) {
      const yTop = top0 + i * leading
      const span = polygonHorizontalSpan(polyPx, yTop, yTop + leading, pad)
      if (!span || span.width < size) { valid = false; break }
      spans.push({ ...span, y: yTop + leading / 2 })
    }
    if (!valid) continue
    const lines = wrapHorizontalToWidths(text, spans.map(s => s.width), v => ctx.measureText(v).width)
    if (!lines || lines.length > k) continue
    const startRow = Math.floor((k - lines.length) / 2)
    const slots = lines.map((lineText, idx) => {
      const span = spans[startRow + idx]!
      return { x: (span.left + span.right) / 2, y: span.y, text: lineText }
    })
    const x1 = Math.min(...slots.map((_, idx) => spans[startRow + idx]!.left))
    const x2 = Math.max(...slots.map((_, idx) => spans[startRow + idx]!.right))
    const y1 = top0 + startRow * leading
    const y2 = y1 + lines.length * leading
    return {
      lines,
      slots,
      rect: normalizeRect({ x: x1 / pageWidth, y: y1 / pageHeight, width: (x2 - x1) / pageWidth, height: (y2 - y1) / pageHeight }),
    }
  }
  return null
}

export function planTypesetting(
  ctx: Pick<CanvasRenderingContext2D, 'font' | 'measureText'>,
  width: number,
  height: number,
  blocks: TranslationBlock[],
  edits: Record<string, TypesettingEdit> = {},
  options: TypesettingOptions = {},
) {
  const plans: TypesettingPlan[] = [], issues: TypesettingIssue[] = []
  for (const block of blocks) {
    const edit = edits[block.id], geometry = block.typesetting, text = (edit?.translation ?? block.translation).trim()
    const fail = (reason: string) => issues.push({ blockId: block.id, reason })
    if (edit?.skip) { fail('已手动跳过'); continue }
    if (!text) { fail('尚无译文'); continue }
    if (!edit?.eraseRect && (!geometry?.safe || !geometry.bubblePolygon?.length || !geometry.textPolygons?.length)) {
      fail(geometry?.reason || '缺少气泡边界，请补做本地识别或手动调整'); continue
    }

    const vertical = shouldRenderVertical(block, edit, options.targetLanguage)
    const rect = normalizeRect(edit?.layoutRect || geometry?.layoutRect || block.rect), margin = width * .0025
    const w = rect.width * width - margin * 2, h = rect.height * height - margin * 2
    if (w <= 0 || h <= 0) { fail('排版区域过小'); continue }

    const bgColor = edit?.bgColor || geometry?.bgColor || '#ffffff'
    const fgColor = edit?.fgColor || geometry?.fgColor || '#000000'
    const fontFamily = edit?.fontFamily || options.defaultFontFamily || 'default'
    const fontWeight = edit?.fontWeight || 'normal'
    const lineHeight = edit?.lineHeight && Number.isFinite(edit.lineHeight) ? Math.min(1.6, Math.max(1.05, edit.lineHeight)) : 1.25
    const strokeWidth = edit?.strokeWidth
    const strokeColor = strokeWidth === 0 ? undefined : (edit?.strokeColor || geometry?.strokeColor || (strokeWidth && strokeWidth > 0 ? autoContrastStroke(fgColor) : undefined))
    const angle = geometry?.angle ?? 0

    const useContour = !edit?.layoutRect && (geometry?.bubblePolygon?.length ?? 0) >= 6
    const polyPx = useContour ? geometry!.bubblePolygon!.map(p => ({ x: p.x * width, y: p.y * height })) : null
    const centerPx = { x: (rect.x + rect.width / 2) * width, y: (rect.y + rect.height / 2) * height }
    const polyBoxH = polyPx ? Math.max(...polyPx.map(p => p.y)) - Math.min(...polyPx.map(p => p.y)) : h
    const polyBoxW = polyPx ? Math.max(...polyPx.map(p => p.x)) - Math.min(...polyPx.map(p => p.x)) : w

    const minimum = width * .008
    const maximum = Math.max(minimum, Math.min(width * .045, (vertical ? polyBoxW : polyBoxH) / lineHeight))

    const attemptRect = (size: number) => {
      if (vertical) {
        const colAdvance = size * lineHeight
        const charStep = size * 1.08
        const maxCols = Math.floor(w / colAdvance)
        if (maxCols < 1) return null
        const cols = wrapDialogueVertical(text, h, charStep)
        if (!cols || cols.length > maxCols) return null
        return { size, lines: cols, rect, contourFitted: false as const }
      }
      ctx.font = resolveTypesettingFont(fontFamily, fontWeight, size)
      const lines = wrapDialogue(text, w, value => ctx.measureText(value).width)
      return lines.length * size * lineHeight <= h && lines.every(line => ctx.measureText(line).width <= w)
        ? { size, lines, rect, contourFitted: false as const }
        : null
    }

    const attempt = (size: number): { size: number; lines: string[]; rect: TranslationRect; slots?: TypesettingSlot[]; contourFitted: boolean } | null => {
      if (polyPx) {
        const contourFit = attemptContourLayout(ctx, polyPx, centerPx, text, size, vertical, width, height, fontFamily, fontWeight, lineHeight)
        if (contourFit) return { size, lines: contourFit.lines, rect: contourFit.rect, slots: contourFit.slots, contourFitted: true }
      }
      return attemptRect(size)
    }

    let best = edit?.fontSize ? attempt(edit.fontSize * width) : null
    if (!edit?.fontSize) {
      let low = minimum, high = maximum
      for (let i = 0; i < 12; i++) {
        const size = (low + high) / 2, fitted = attempt(size)
        if (fitted) { best = fitted; low = size } else high = size
      }
      best ||= attempt(minimum)
    }
    if (!best) { fail('译文放不下，请调整区域、字号或译文'); continue }

    plans.push({
      block,
      rect: best.rect,
      fontSize: best.size,
      lines: best.lines,
      vertical,
      angle,
      bgColor,
      fgColor,
      strokeColor,
      strokeWidth,
      fontFamily,
      fontWeight,
      lineHeight,
      eraseRect: edit?.eraseRect && normalizeRect(edit.eraseRect),
      slots: best.slots,
      contourFitted: best.contourFitted,
    })
  }

  const overlapping = new Set<string>()
  for (const a of plans) for (const b of plans) {
    if (a === b) continue
    if (Math.max(a.rect.x, b.rect.x) < Math.min(a.rect.x + a.rect.width, b.rect.x + b.rect.width) && Math.max(a.rect.y, b.rect.y) < Math.min(a.rect.y + a.rect.height, b.rect.y + b.rect.height)) overlapping.add(a.block.id)
  }
  for (const blockId of overlapping) issues.push({ blockId, reason: '对白排版区域重叠，请手动调整后导出' })
  return { plans: plans.filter(plan => !overlapping.has(plan.block.id)), issues }
}

function polygon(ctx: CanvasRenderingContext2D, points: TranslationPoint[], width: number, height: number) {
  ctx.beginPath(); points.forEach((p, i) => i ? ctx.lineTo(p.x * width, p.y * height) : ctx.moveTo(p.x * width, p.y * height)); ctx.closePath()
}

function decodeImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('patch decode failed'))
    img.src = src
  })
}

/** The same transparent patches are used for reading and full-resolution export. */
export async function renderTypesetting(
  width: number,
  height: number,
  blocks: TranslationBlock[],
  edits: Record<string, TypesettingEdit> = {},
  options: TypesettingOptions = {},
) {
  await loadDialogueFont()
  const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height
  const ctx = canvas.getContext('2d')!, { plans, issues } = planTypesetting(ctx, width, height, blocks, edits, options)

  const patches = new Map<string, HTMLImageElement>()
  await Promise.all(plans.map(async plan => {
    const g = plan.block.typesetting
    if (plan.eraseRect || g?.eraseMode !== 'inpaint' || !g.inpaintPatch || !g.patchRect || patches.has(g.inpaintPatch)) return
    try { patches.set(g.inpaintPatch, await decodeImage(g.inpaintPatch)) } catch { /* fallback to solid fill if decode fails */ }
  }))

  // Erase all regions first, so adjacent regions never erase already drawn translations.
  for (const plan of plans) {
    ctx.save()
    const g = plan.block.typesetting
    if (plan.eraseRect) {
      const r = plan.eraseRect
      ctx.fillStyle = plan.bgColor
      ctx.fillRect(r.x * width, r.y * height, r.width * width, r.height * height)
    } else if (g?.eraseMode === 'inpaint' && g.inpaintPatch && g.patchRect && patches.has(g.inpaintPatch)) {
      polygon(ctx, g.bubblePolygon!, width, height); ctx.clip()
      const pr = g.patchRect
      ctx.drawImage(patches.get(g.inpaintPatch)!, pr.x * width, pr.y * height, pr.width * width, pr.height * height)
    } else {
      ctx.fillStyle = plan.bgColor; ctx.strokeStyle = plan.bgColor; ctx.lineJoin = 'round'
      polygon(ctx, g!.bubblePolygon!, width, height); ctx.clip()
      ctx.lineWidth = Math.max(1, (g!.padding || .001) * Math.max(width, height) * 2)
      for (const points of g!.textPolygons!) { polygon(ctx, points, width, height); ctx.fill(); ctx.stroke() }
    }
    ctx.restore()
  }

  for (const plan of plans) {
    ctx.save()
    const r = plan.rect
    const g = plan.block.typesetting
    if (plan.contourFitted && g?.bubblePolygon?.length) {
      polygon(ctx, g.bubblePolygon, width, height); ctx.clip()
    } else {
      ctx.beginPath(); ctx.rect(r.x * width, r.y * height, r.width * width, r.height * height); ctx.clip()
    }

    if (Math.abs(plan.angle) >= 3) {
      const cx = (r.x + r.width / 2) * width, cy = (r.y + r.height / 2) * height
      ctx.translate(cx, cy); ctx.rotate(plan.angle * Math.PI / 180); ctx.translate(-cx, -cy)
    }

    ctx.font = resolveTypesettingFont(plan.fontFamily, plan.fontWeight, plan.fontSize)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'

    const passes: ('stroke' | 'fill')[] = plan.strokeColor ? ['stroke', 'fill'] : ['fill']
    for (const pass of passes) {
      if (pass === 'stroke') {
        ctx.strokeStyle = plan.strokeColor!
        ctx.lineWidth = plan.strokeWidth && plan.strokeWidth > 0 ? Math.max(1.5, plan.fontSize * (plan.strokeWidth * 0.055)) : Math.max(2, plan.fontSize * 0.14)
        ctx.lineJoin = 'round'
        ctx.miterLimit = 2
      } else {
        ctx.fillStyle = plan.fgColor
      }

      if (plan.vertical) {
        const colAdvance = plan.fontSize * plan.lineHeight
        const charStep = plan.fontSize * 1.08
        const slots = plan.slots || plan.lines.map((colText, i) => {
          const totalW = plan.lines.length * colAdvance
          const rightEdge = (r.x + r.width / 2) * width + totalW / 2
          const x = rightEdge - i * colAdvance - colAdvance / 2
          const colH = [...colText].length * charStep
          const y = r.y * height + (r.height * height - colH) / 2 + charStep / 2
          return { x, y, text: colText }
        })
        for (const slot of slots) {
          const chars = [...slot.text]
          chars.forEach((ch, idx) => {
            const cy = slot.y + idx * charStep
            if (ROTATED_VERTICAL_CHARS.has(ch)) {
              ctx.save()
              ctx.translate(slot.x, cy); ctx.rotate(Math.PI / 2)
              if (pass === 'stroke') ctx.strokeText(ch, 0, 0)
              else ctx.fillText(ch, 0, 0)
              ctx.restore()
            } else {
              if (pass === 'stroke') ctx.strokeText(ch, slot.x, cy)
              else ctx.fillText(ch, slot.x, cy)
            }
          })
        }
      } else {
        const leading = plan.fontSize * plan.lineHeight
        const slots = plan.slots || plan.lines.map((line, i) => {
          const top = r.y * height + (r.height * height - plan.lines.length * leading) / 2 + leading / 2
          return { x: (r.x + r.width / 2) * width, y: top + i * leading, text: line }
        })
        for (const slot of slots) {
          if (pass === 'stroke') ctx.strokeText(slot.text, slot.x, slot.y)
          else ctx.fillText(slot.text, slot.x, slot.y)
        }
      }
    }
    ctx.restore()
  }
  return { canvas, issues }
}
