import type { ComicFormat } from '../types'
import { IMAGE_RE } from './library'

export const isImage = (n: string) => IMAGE_RE.test(n)
export const SINGLE_RE = /\.pdf$/i

export function classify(name: string): ComicFormat | 'image' | null {
  if (/\.pdf$/i.test(name)) return 'pdf'
  if (isImage(name)) return 'image'
  return null
}

export function mimeForImage(name: string) {
  const extension = name.split('.').pop()?.toLowerCase()
  return extension === 'png' ? 'image/png' : extension === 'webp' ? 'image/webp' : extension === 'gif' ? 'image/gif' : 'image/jpeg'
}

// Natural-order sort by filename (so 1.jpg < 2.jpg < 10.jpg). Used for every
// place that orders page/image files so reading order is always correct.
export function byName<T extends { name: string }>(a: T, b: T): number {
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
}
