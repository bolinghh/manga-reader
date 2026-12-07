import { readFile } from '@tauri-apps/plugin-fs'
import type { ReaderFile } from '../types'
import { readBrowserPage } from './libraryPersistence'
import { readArchivePage } from './archiveReader'
import { throwIfAborted } from '../utils/translationImage'

/** Shared lazy reads for the reader, thumbnails and background translation. */
export async function readerFileBlob(file: ReaderFile, signal?: AbortSignal): Promise<Blob> {
  if (signal) throwIfAborted(signal)
  let result: Blob
  if (file.kind === 'file') result = file.file
  else if (file.kind === 'cached-page') result = await readBrowserPage(file.comicId, file.pageIndex)
  else if (file.kind === 'archive-page') result = await readArchivePage(file.sourceToken, file.pageIndex, signal)
  else if (file.kind === 'fsa-handle') result = await file.handle.getFile()
  else if (file.kind === 'native-path') result = new Blob([await readFile(file.path)], { type: file.type })
  else {
    const response = await fetch(file.documentUrl || file.url, { signal })
    if (!response.ok) throw new Error('原文件读取失败，请重新关联漫画。')
    result = await response.blob()
  }
  if (signal) throwIfAborted(signal)
  return result
}
