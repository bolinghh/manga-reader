import type { PDFPageProxy } from 'pdfjs-dist'
import type { Comic } from '../types'
import { throwIfAborted } from '../utils/translationImage'

interface BitmapLayout {
  fit: Comic['fit']; mode: 'single' | 'double'; width: number; height: number; dpr: number
  sharpen: (canvas: HTMLCanvasElement) => Promise<void>
}

/** Base-resolution processing and a bounded display bitmap keep high-DPI pages within 12 MP. */
export async function renderPdfBitmap(page: PDFPageProxy, canvas: HTMLCanvasElement, signal: AbortSignal, layout: BitmapLayout) {
  throwIfAborted(signal)
  const base = page.getViewport({ scale: 1 })
  let fitScale: number
  if (layout.fit === 'height') fitScale = Math.max(0.1, (layout.height - 32) / base.height)
  else if (layout.fit === 'actual') fitScale = 1
  else fitScale = Math.max(0.1, (layout.mode === 'double' ? (layout.width - 36) / 2 : layout.width - 32) / base.width)
  const baseVp = page.getViewport({ scale: Math.min(fitScale, Math.sqrt(12_000_000 / (base.width * base.height))) })
  const dpr = Math.min(layout.dpr || 1, Math.sqrt(12_000_000 / Math.max(1, base.width * base.height * fitScale * fitScale)))
  const dprVp = page.getViewport({ scale: fitScale * dpr })
  canvas.width = baseVp.width; canvas.height = baseVp.height
  const task = page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport: baseVp })
  const abort = () => task.cancel()
  signal.addEventListener('abort', abort, { once: true })
  try { await task.promise; throwIfAborted(signal) }
  finally { signal.removeEventListener('abort', abort) }
  await layout.sharpen(canvas)
  throwIfAborted(signal)
  return { canvas, dprVp, dpr }
}
