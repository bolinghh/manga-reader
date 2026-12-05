import type { ComicFormat } from '../types'
import { openBrowserArchiveReader, readArchivePage } from './archiveReader'
import { closeNativeReaderFiles } from './nativeReader'

export async function makeCover(file: File): Promise<string | undefined> {
  let url = ''
  try {
    const img = new Image()
    url = URL.createObjectURL(file)
    await new Promise((res, rej) => {
      img.onload = res
      img.onerror = rej
      img.src = url
    })
    const w = Math.min(img.width, 480)
    const h = Math.round((img.height * w) / img.width)
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    c.getContext('2d')!.drawImage(img, 0, 0, w, h)
    return c.toDataURL('image/jpeg', 0.7)
  } catch {
    return undefined
  } finally {
    if (url) URL.revokeObjectURL(url)
  }
}

// 按格式生成封面缩略图: 图片走 makeCover; PDF 走 pdfCover(动态 import pdfjs, 不污染主包)。
// 其他格式(目前无)返回 undefined。
export async function makeCoverFor(format: ComicFormat, files: File[]): Promise<string | undefined> {
  if (!files.length) return undefined
  if (format === 'images') return makeCover(files[0])
  if (format === 'pdf') {
    try {
      const { pdfCover } = await import('../utils/pdfCover')
      return await pdfCover(files[0])
    } catch {
      return undefined
    }
  }
  return undefined
}

export async function archiveDetails(file: File) {
  const pages = await openBrowserArchiveReader(await file.arrayBuffer(), file.name)
  try {
    const first = pages[0]
    const cover = first ? await makeCover(await readArchivePage(first.sourceToken, first.pageIndex)) : undefined
    return { totalPages: pages.length, cover }
  } finally { await closeNativeReaderFiles(pages) }
}
