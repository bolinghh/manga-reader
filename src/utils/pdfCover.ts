// 渲染 PDF 首页为封面缩略图(dataURL), 用于书架展示。
// 失败(损坏/不支持)返回 undefined, 不阻断导入流程。
export async function pdfCover(source: File | string, maxW = 480): Promise<string | undefined> {
  let doc: any = null
  try {
    const { openPdfLoadingTask } = await import('../services/pdfDocument')
    doc = await (await openPdfLoadingTask(typeof source === 'string' ? { url: source } : { data: await source.arrayBuffer() })).promise
    const page = await doc.getPage(1)
    const base = page.getViewport({ scale: 1 })
    const scale = Math.min(1, maxW / base.width)
    const vp = page.getViewport({ scale })
    const canvas = document.createElement('canvas')
    canvas.width = vp.width
    canvas.height = vp.height
    const ctx = canvas.getContext('2d')!
    await page.render({ canvasContext: ctx, viewport: vp }).promise
    return canvas.toDataURL('image/jpeg', 0.7)
  } catch {
    return undefined
  } finally {
    try {
      doc?.destroy?.()
    } catch {
      /* ignore */
    }
  }
}
