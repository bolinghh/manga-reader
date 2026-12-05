import type { Comic, ReaderFile } from '../types'
import { naturalCompare } from '../utils/library'
import { byName, isImage, mimeForImage } from '../utils/libraryFormats'
import { db, safePut } from './libraryPersistence'
import { sessionGet, sessionSet } from './librarySessionCache'
import { nativeFileInfo } from './nativeFiles'
import { openNativeReaderSource } from './nativeReader'
import { openBrowserArchiveReader } from './archiveReader'

function fileReaderSources(files: File[]): ReaderFile[] {
  return files.map((file) => ({ kind: 'file', name: file.name, type: file.type, file }))
}

function handleReaderSources(handles: FileSystemFileHandle[]): ReaderFile[] {
  return handles.map((handle) => ({
    kind: 'fsa-handle',
    name: handle.name,
    type: /\.pdf$/i.test(handle.name) ? 'application/pdf' : mimeForImage(handle.name),
    handle,
  }))
}


// Resolve concrete files for a comic (re-opening)
async function markReadable(comic: Comic) {
  if (comic.source.status !== 'available' && comic.source.status !== 'content-changed') {
    comic.source.status = 'available'
    await safePut(comic)
  }
}

export async function resolveFiles(comic: Comic): Promise<ReaderFile[]> {
  const s = comic.source
  if (s.type === 'native-dir') {
    if (!s.rootPath || !s.pagePaths?.length) throw new Error('目录来源信息不完整，请重新关联。')
    try { await nativeFileInfo(s.pagePaths[0]) } catch {
      s.status = 'missing'
      await safePut(comic)
      throw new Error('原图片目录已移动或文件缺失，请在书目管理中重新关联。')
    }
    const files = await openNativeReaderSource(s.rootPath, s.pagePaths)
    await markReadable(comic)
    return files
  }
  if (s.type === 'native-file') {
    if (!s.path) throw new Error('文件来源信息不完整，请重新关联。')
    try { await nativeFileInfo(s.path) } catch {
      s.status = 'missing'
      await safePut(comic)
      throw new Error('原文件已移动或缺失，请在书目管理中重新关联。')
    }
    const files = await openNativeReaderSource(s.path)
    await markReadable(comic)
    return files
  }
  if (s.type === 'input' || s.type === 'web-cache') {
    if (s.archive) {
      const pages = await openBrowserArchiveReader(await s.archive.arrayBuffer(), s.archive.name)
      await markReadable(comic)
      return pages
    }
    const mem = sessionGet(comic.id)
    if (mem && mem.length) {
      await markReadable(comic)
      return fileReaderSources(mem)
    }
    // 刷新后内存 session 已丢失 -> 从 IndexedDB 还原字节重建 File, 漫画仍可重开
    try {
      const rec = await db.blobs.get(comic.id)
      if (rec?.pages?.length) {
        await markReadable(comic)
        return rec.pages.map((page, pageIndex) => ({ kind: 'cached-page', ...page, comicId: comic.id, pageIndex }))
      }
      // 压缩包: 还原原始压缩包字节后按需解压(比存全部图片省空间)
      // 每次打开建立独立目录与有界页面缓存，不展开整本漫画。
      if (rec?.archive) {
        const pages = await openBrowserArchiveReader(rec.archive.data, rec.archive.name)
        if (pages.length) {
          await markReadable(comic)
          return pages
        }
      }
      if (rec?.files?.length) {
        const restored = rec.files.map((f) => new File([f.data], f.name, { type: f.type }))
        sessionSet(comic.id, restored)
        await markReadable(comic)
        return fileReaderSources(restored)
      }
    } catch {
      /* 还原失败则回退到内存 files */
    }
    if (s.files?.length) {
      await markReadable(comic)
      return fileReaderSources(s.files)
    }
    s.status = 'missing'
    await safePut(comic)
    return []
  }
  // 句柄因缺少持久权限未被持久化 -> 重新向用户请求目录/文件权限
  if (s.type === 'fsa-dir') {
    // #1: 复用会话内已解析结果, 避免每次打开都 getFile() 物化整本(文件夹图片多时尤甚)
    const cached = sessionGet(comic.id)
    if (cached && cached.length) return fileReaderSources(cached)
    const describe = async (handle: any): Promise<FileSystemFileHandle[]> => {
      const out: FileSystemFileHandle[] = []
      for await (const [, h] of handle.entries()) {
        if (h.kind === 'file' && isImage(h.name)) out.push(h)
      }
      out.sort(byName)
      return out
    }
    if (!s.dirHandle) {
      try {
        // @ts-ignore
        const handle: FileSystemDirectoryHandle = await window.showDirectoryPicker()
        const handles = await describe(handle)
        const expectedNames = [...(s.filePaths || [])].sort(naturalCompare)
        const actualNames = handles.map((page) => page.name).sort(naturalCompare)
        if (
          (s.dirPath && handle.name !== s.dirPath)
          || (comic.totalPages && handles.length !== comic.totalPages)
          || (expectedNames.length && expectedNames.some((name, index) => name !== actualNames[index]))
        ) {
          throw new Error(`所选目录与原书来源不匹配。应为“${s.dirPath || comic.title}”，共 ${comic.totalPages || '未知'} 页。`)
        }
        s.dirHandle = handle
        await markReadable(comic)
        return handleReaderSources(handles)
      } catch (error: any) {
        if (error?.message?.includes('不匹配')) throw error
        return []
      }
    }
    const files = handleReaderSources(await describe(s.dirHandle))
    if (files.length) await markReadable(comic)
    return files
  }
  if (s.type === 'fsa-file') {
    // #1: 同上, 缓存解析结果
    const cached = sessionGet(comic.id)
    if (cached && cached.length) return fileReaderSources(cached)
    if (!s.fileHandles || !s.fileHandles.length) {
      try {
        // @ts-ignore
        const handles: FileSystemFileHandle[] = await window.showOpenFilePicker({ multiple: true })
        handles.sort(byName)
        const expected = [...(s.filePaths || [])].sort(naturalCompare)
        const actual = handles.map((handle) => handle.name).sort(naturalCompare)
        if (expected.length && (expected.length !== actual.length || expected.some((name, index) => name !== actual[index]))) {
          throw new Error(`所选文件与原书来源不匹配，需要选择原来的 ${expected.length} 个文件。`)
        }
        s.fileHandles = handles
        await markReadable(comic)
        return handleReaderSources(handles)
      } catch (error: any) {
        if (error?.message?.includes('不匹配')) throw error
        return []
      }
    }
    await markReadable(comic)
    return handleReaderSources([...s.fileHandles].sort(byName))
  }
  return fileReaderSources(s.files || [])
}
