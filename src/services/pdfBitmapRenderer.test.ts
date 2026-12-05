import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFPageProxy } from 'pdfjs-dist'
import { renderPdfBitmap } from './pdfBitmapRenderer'
beforeEach(() => vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D))
describe('bounded PDF bitmap rendering', () => {
  it('caps both base processing and high-DPI output on oversized windows', async () => {
    const page = { getViewport: ({ scale }: { scale: number }) => ({ width: 1000 * scale, height: 2000 * scale }), render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })) } as unknown as PDFPageProxy
    const canvas = document.createElement('canvas'), sharpen = vi.fn(async () => {})
    const output = await renderPdfBitmap(page, canvas, new AbortController().signal, { fit: 'width', mode: 'single', width: 8000, height: 4000, dpr: 3, sharpen })
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(12_000_000)
    expect(output.dprVp.width * output.dprVp.height).toBeLessThanOrEqual(12_000_001)
    expect(sharpen).toHaveBeenCalledExactlyOnceWith(canvas)
  })
  it('cancels an active PDF render before sharpening', async () => {
    const control = new AbortController(), sharpen = vi.fn(async () => {})
    let reject!: (cause: Error) => void
    const task = { promise: new Promise<void>((_yes, no) => { reject = no }), cancel: vi.fn(() => reject(new Error('cancelled'))) }
    const page = { getViewport: () => ({ width: 1000, height: 2000 }), render: () => task } as unknown as PDFPageProxy
    const result = renderPdfBitmap(page, document.createElement('canvas'), control.signal, { fit: 'width', mode: 'single', width: 800, height: 600, dpr: 1, sharpen }).catch(cause => cause.message)
    control.abort()
    expect(await result).toBe('cancelled'); expect(task.cancel).toHaveBeenCalledOnce(); expect(sharpen).not.toHaveBeenCalled()
  })
})
