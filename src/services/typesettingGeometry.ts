import type { TranslationBlock, TranslationPoint, TranslationRect, TypesettingGeometry } from '../types/translation'
import { normalizeRect } from '../utils/translationImage'

const HEX_COLOR = /^#[0-9a-f]{6}$/i
const PATCH_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/
const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

function validColor(value: unknown): string | undefined {
  return typeof value === 'string' && HEX_COLOR.test(value) ? value.toLowerCase() : undefined
}

export function mergeTypesettingGeometry(old: TranslationBlock[], fresh: TranslationBlock[]) {
  const normalized = (text: string) => text.replace(/\s/g, '')
  const used = new Set<string>()
  return old.map(block => {
    if (block.typesetting) return block
    const candidates = fresh.filter(value => !used.has(value.id) && normalized(value.source) === normalized(block.source) && Math.max(value.rect.x, block.rect.x) < Math.min(value.rect.x + value.rect.width, block.rect.x + block.rect.width) && Math.max(value.rect.y, block.rect.y) < Math.min(value.rect.y + value.rect.height, block.rect.y + block.rect.height))
    if (candidates.length !== 1) return { ...block, typesetting: { safe: false, reason: '原文或位置未能对应，请手动调整' } }
    used.add(candidates[0]!.id)
    return { ...block, typesetting: candidates[0]!.typesetting || { safe: false, reason: 'OCR 服务不支持气泡边界，请升级本地服务' } }
  })
}

export function parseTypesettingGeometry(raw: unknown, rawArea: TranslationRect): TypesettingGeometry | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const area = normalizeRect(rawArea)
  const value = raw as Record<string, any>
  if (value.safe !== true) return { safe: false, reason: typeof value.reason === 'string' ? value.reason.slice(0, 200) : '需要手动调整区域' }
  const mapPoint = (px: number, py: number): TranslationPoint => ({
    x: clamp01(area.x + px / 1000 * area.width),
    y: clamp01(area.y + py / 1000 * area.height),
  })
  const mapBox = (l: number, t: number, r: number, b: number): TranslationRect => normalizeRect({
    x: area.x + l / 1000 * area.width,
    y: area.y + t / 1000 * area.height,
    width: (r - l) / 1000 * area.width,
    height: (b - t) / 1000 * area.height,
  })
  const polygon = (points: unknown): TranslationPoint[] => {
    if (!Array.isArray(points) || points.length < 3 || points.length > 256) throw new Error()
    return points.map(p => {
      if (!Array.isArray(p) || p.length !== 2 || !p.every(n => Number.isFinite(n) && n >= 0 && n <= 1000)) throw new Error()
      return mapPoint(p[0], p[1])
    })
  }
  try {
    if (!Array.isArray(value.textPolygons) || !value.textPolygons.length || value.textPolygons.length > 1500) throw new Error()
    const [l, t, r, b] = value.layoutBox || []
    if (![l, t, r, b].every(n => Number.isFinite(n) && n >= 0 && n <= 1000) || r <= l || b <= t) throw new Error()
    const eraseMode = value.eraseMode === 'inpaint' ? 'inpaint' : value.eraseMode === 'fill' || value.eraseMode === undefined ? 'fill' : null
    if (!eraseMode) return { safe: false, reason: '背景修复数据无效，请重新识别或手动调整' }

    let inpaintPatch: string | undefined
    let patchRect: TranslationRect | undefined
    if (eraseMode === 'inpaint') {
      const [pl, pt, pr, pb] = value.patchBox || []
      if (
        typeof value.inpaintPatch !== 'string' ||
        value.inpaintPatch.length > 40_000 ||
        !PATCH_URL.test(value.inpaintPatch) ||
        ![pl, pt, pr, pb].every(n => Number.isFinite(n) && n >= 0 && n <= 1000) ||
        pr <= pl || pb <= pt
      ) {
        return { safe: false, reason: '背景修复数据无效，请重新识别或手动调整' }
      }
      inpaintPatch = value.inpaintPatch
      patchRect = mapBox(pl, pt, pr, pb)
    }

    const direction = value.direction === 'v' ? 'v' : value.direction === 'h' ? 'h' : undefined
    const angle = typeof value.angle === 'number' && Number.isFinite(value.angle) ? Math.max(-45, Math.min(45, value.angle)) : undefined

    return {
      safe: true,
      textPolygons: value.textPolygons.map(polygon),
      bubblePolygon: polygon(value.bubblePolygon),
      layoutRect: mapBox(l, t, r, b),
      padding: Math.min(.005, Math.max(0, Number(value.padding) || 0) / 1000 * Math.min(area.width, area.height)),
      bgColor: validColor(value.bgColor),
      fgColor: validColor(value.fgColor),
      strokeColor: validColor(value.strokeColor),
      direction,
      angle,
      eraseMode,
      ...(inpaintPatch && patchRect ? { inpaintPatch, patchRect } : {}),
    }
  } catch { return { safe: false, reason: '气泡边界信息无效，请重新识别或手动调整' } }
}
