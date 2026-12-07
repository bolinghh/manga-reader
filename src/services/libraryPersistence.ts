import Dexie from 'dexie'
import type { Bookmark, Comic, ComicSource, ReadingSession } from '../types'
import { makeSourceId, makeSourceKey, isImage } from '../utils/library'

// 持久化 input 类型导入的「原始文件字节」。浏览器无法持久化 File/Blob 对象
// (本环境开启 COOP/COEP 后尤甚, 直接 put 会抛 DataCloneError), 但 ArrayBuffer
// 是可结构化克隆的, 因此落盘时用 ArrayBuffer, 重开时再重建为 File。
interface ComicBlob {
  id: string
  // Directory images use a lightweight manifest; individual page bytes are read on demand.
  pages?: { name: string; type: string }[]
  // 已解压图片 / 单文件(PDF): 直接存源文件字节, 重开时重建 File[]
  files?: { name: string; type: string; data: ArrayBuffer }[]
  // 压缩包: 只存「原始压缩包一个文件」(而非解压后的全部图片字节), 重开时再解压。
  // 这样 IndexedDB 占用从「未压缩图片总和」降到「一个压缩包」, 通常小好几倍。
  archive?: { name: string; type: string; data: ArrayBuffer }
}

interface CoverRecord {
  comicId: string
  blob: Blob
  updatedAt: number
}

function dataUrlToBlob(value: string): Blob {
  const [header, body = ''] = value.split(',', 2)
  const mime = header.match(/^data:([^;,]+)/)?.[1] || 'image/jpeg'
  const bytes = header.includes(';base64') ? Uint8Array.from(atob(body), (char) => char.charCodeAt(0)) : new TextEncoder().encode(decodeURIComponent(body))
  return new Blob([bytes], { type: mime })
}

class LuminaDB extends Dexie {
  comics!: Dexie.Table<Comic, string>
  bookmarks!: Dexie.Table<Bookmark, string>
  blobs!: Dexie.Table<ComicBlob, string>
  covers!: Dexie.Table<CoverRecord, string>
  readingSessions!: Dexie.Table<ReadingSession, string>
  constructor() {
    super('lumina')
    this.version(1).stores({
      comics: 'id, title, format, addedAt, lastReadAt',
      bookmarks: 'id, comicId, createdAt',
    })
    // v2: 新增 blobs 表, 持久化 input 导入的源文件字节, 使刷新后仍可重开漫画
    this.version(2).stores({
      blobs: 'id',
    })
    this.version(3).stores({
      comics: 'id, title, format, addedAt, lastReadAt, sourceKey, series',
      bookmarks: 'id, comicId, createdAt',
      blobs: 'id',
    }).upgrade(async (tx) => {
      await tx.table('comics').toCollection().modify((comic: Comic) => {
        comic.tags ||= []
        comic.lastReadAt ||= 0
        comic.lastPosition ||= 0
        comic.fit ||= 'width'
        comic.pageMode ||= 'single'
        comic.pageDir ||= 'ltr'
        comic.readMode ||= 'page'
        if (!comic.sourceKey) {
          const sourcePath = comic.source?.rootPath || comic.source?.path || comic.source?.dirPath || comic.source?.filePaths?.join('|') || `${comic.title}|${comic.format}`
          comic.sourceKey = makeSourceKey(sourcePath)
        }
        if (comic.source?.type === 'fsa-dir' || comic.source?.type === 'fsa-file') {
          comic.source.status ||= 'migration-required'
        }
      })
    })
    this.version(4).stores({
      comics: 'id, title, format, addedAt, lastReadAt, sourceKey, sourceId, series',
      bookmarks: 'id, comicId, createdAt',
      blobs: 'id',
      covers: 'comicId, updatedAt',
      readingSessions: 'id, comicId, startedAt, endedAt',
    }).upgrade(async (tx) => {
      const comics = await tx.table<Comic>('comics').toArray()
      const covers: CoverRecord[] = []
      for (const comic of comics) {
        comic.sourceId ||= makeSourceId(comic.source?.rootPath || comic.source?.path || comic.sourceKey || comic.id)
        comic.contentSignature ||= comic.sourceKey
        comic.favorite ||= false
        if (comic.cover?.startsWith('data:')) {
          try {
            covers.push({ comicId: comic.id, blob: dataUrlToBlob(comic.cover), updatedAt: Date.now() })
            comic.cover = undefined
          } catch {
            // Keep the legacy data URL when conversion fails.
          }
        }
      }
      if (covers.length) await tx.table('covers').bulkPut(covers)
      await tx.table('comics').bulkPut(comics)
    })
  }
}
export const db = new LuminaDB()

// IndexedDB 只能结构化克隆「可克隆」值。FileSystemDirectoryHandle /
// FileSystemFileHandle, 以及本环境下(开启 COOP/COEP 跨源隔离后)的 File/Blob,
// 都不可克隆, 直接 put 会抛 DataCloneError。
//
// 因此持久化时只保留「可序列化的元数据」:
//   - fsa 句柄 -> 退化为路径(dirPath / filePaths), 重开时重新请求权限
//   - input 的 File[] -> 字节缓存单独落盘, 元数据只保留路径和状态
// 内存中的 comics 始终保留完整副本(含句柄/File[]), 保证本次会话内读取正常。
export function toPersistable(c: Comic): Comic {
  const s = c.source
  let source: ComicSource
  if (s.type === 'fsa-dir') {
    source = {
      type: 'fsa-dir',
      dirPath: s.dirPath || (s.dirHandle as any)?.name,
      filePaths: s.filePaths ? [...s.filePaths] : undefined,
      signature: s.signature,
      status: s.status,
    }
  } else if (s.type === 'fsa-file') {
    source = { type: 'fsa-file', filePaths: s.filePaths || (s.fileHandles || []).map((h: any) => h.name), signature: s.signature, status: s.status }
  } else if (s.type === 'native-dir') {
    source = { type: s.type, rootPath: s.rootPath, pagePaths: s.pagePaths ? [...s.pagePaths] : [], signature: s.signature, status: s.status }
  } else if (s.type === 'native-file') {
    source = { type: s.type, path: s.path, signature: s.signature, status: s.status }
  } else {
    // 文件字节存于独立缓存, 不把 File 对象写入元数据。
    source = {
      type: s.type === 'web-cache' ? 'web-cache' : 'input',
      filePaths: s.filePaths ? [...s.filePaths] : undefined,
      status: s.status,
    }
  }
  return {
    id: c.id,
    title: c.title,
    format: c.format,
    cover: c.cover,
    addedAt: c.addedAt,
    lastReadAt: c.lastReadAt,
    lastPosition: c.lastPosition,
    totalPages: c.totalPages,
    tags: c.tags ? [...c.tags] : [],
    source,
    sourceKey: c.sourceKey,
    sourceId: c.sourceId,
    contentSignature: c.contentSignature,
    favorite: c.favorite,
    series: c.series,
    pageMode: c.pageMode,
    pageDir: c.pageDir,
    readMode: c.readMode,
    fit: c.fit,
    spreadOffset: c.spreadOffset,
    autoSpread: c.autoSpread,
    rotation: c.rotation,
    autoCrop: c.autoCrop,
  }
}

// 极端兜底: 保留可序列化的路径与状态, 只剥离不可克隆句柄/File。
// 这一步保证无论什么运行环境, 元数据一定写得进 IndexedDB, 不会再抛 DataCloneError。
function metaOnly(c: Comic): Comic {
  const s = c.source
  return {
    ...toPersistable(c),
    cover: undefined,
    source: {
      type: s.type,
      rootPath: s.rootPath,
      path: s.path,
      pagePaths: s.pagePaths ? [...s.pagePaths] : undefined,
      dirPath: s.dirPath,
      filePaths: s.filePaths ? [...s.filePaths] : undefined,
      signature: s.signature,
      status: s.status,
    },
  }
}

export async function safePut(comic: Comic): Promise<boolean> {
  const persisted = toPersistable(comic)
  const coverUrl = comic.cover?.startsWith('data:') ? comic.cover : null
  try {
    if (coverUrl) {
      try {
        const blob = dataUrlToBlob(coverUrl)
        persisted.cover = undefined
        await db.transaction('rw', db.covers, db.comics, async () => {
          await db.covers.put({ comicId: comic.id, blob, updatedAt: Date.now() })
          await db.comics.put(persisted)
        })
        comic.cover = undefined
        return true
      } catch (coverError) {
        console.warn('[library] 封面拆分保存失败，暂时保留旧字段:', coverError)
        persisted.cover = comic.cover
      }
    }
    await db.comics.put(persisted)
    return true
  } catch (e: any) {
    // 退化: 剥离不可克隆对象但保留路径定位信息; 仍失败则仅内存保留, 绝不抛未捕获异常
    try {
      await db.comics.put(metaOnly(comic))
      return true
    } catch (e2: any) {
      console.error('[library] 漫画元数据落盘失败(已忽略, 仅内存保留):', e2)
      return false
    }
  }
}

// 将 input 导入的源文件字节落盘到 blobs 表, 刷新后可通过 resolveFiles 还原为 File 重开。
// 失败(如超出 IndexedDB 配额)仅告警并降级: 当前会话仍能读, 但刷新后需重新导入。
export async function persistBlobs(id: string, files: File[]): Promise<boolean> {
  try {
    if (files.length && files.every((file) => isImage(file.name))) {
      await saveBrowserPages(id, files)
      try {
        await db.blobs.put({ id, pages: files.map((file) => ({ name: file.name, type: file.type })) })
      } catch (error) {
        await deleteBrowserPages(id).catch(() => undefined)
        throw error
      }
      return true
    }
    const out = await Promise.all(
      files.map(async (f) => ({ name: f.name, type: f.type, data: await f.arrayBuffer() })),
    )
    await db.blobs.put({ id, files: out })
    return true
  } catch (e: any) {
    console.warn('[library] 源文件字节持久化失败(刷新后该漫画需重新导入):', e)
    return false
  }
}

// 压缩包导入专用: 只落盘「原始压缩包一个文件」, 刷新时 resolveFiles 再按需解压。
// 相比 persistBlobs(存解压后的全部图片), IndexedDB 占用通常小好几倍。
export async function persistArchive(id: string, file: File): Promise<boolean> {
  try {
    const data = await file.arrayBuffer()
    await db.blobs.put({ id, archive: { name: file.name, type: file.type, data } })
    return true
  } catch (e: any) {
    console.warn('[library] 压缩包字节持久化失败(刷新后该漫画需重新导入):', e)
    return false
  }
}

interface CachedPage { comicId: string; index: number; name: string; type: string; data: ArrayBuffer }
const pageCacheDb = new Dexie('lumina-pages')
pageCacheDb.version(1).stores({ pages: '[comicId+index], comicId' })
const cachedPages = pageCacheDb.table<CachedPage, [string, number]>('pages')

export async function saveBrowserPages(comicId: string, files: File[]): Promise<void> {
  await deleteBrowserPages(comicId)
  try {
    for (let index = 0; index < files.length; index++) {
      const file = files[index]
      await cachedPages.put({ comicId, index, name: file.name, type: file.type, data: await file.arrayBuffer() })
    }
  } catch (error) {
    await deleteBrowserPages(comicId).catch(() => undefined)
    throw error
  }
}

export async function readBrowserPage(comicId: string, index: number): Promise<File> {
  const page = await cachedPages.get([comicId, index])
  if (!page) throw new Error('此页的浏览器缓存已失效，请重新导入原漫画。')
  return new File([page.data], page.name, { type: page.type })
}

export async function deleteBrowserPages(comicId: string): Promise<void> {
  await cachedPages.where('comicId').equals(comicId).delete()
}

export async function clearBrowserPages(): Promise<void> {
  await cachedPages.clear()
}

const SESSION_MAX = 8
const MEMORY_BYTES = 192 * 1024 * 1024
const sizeOfFiles = (files: File[]) => files.reduce((size, file) => size + file.size, 0)
let totalSessionBytes = 0
export const session = new Map<string, File[]>()
export const restorableIds = new Set<string>()

export function sessionGet(id: string): File[] | undefined {
  const value = session.get(id)
  if (value === undefined) return undefined
  session.delete(id)
  session.set(id, value)
  return value
}
export function sessionSet(id: string, files: File[]) {
  const prev = session.get(id)
  if (prev) {
    totalSessionBytes = Math.max(0, totalSessionBytes - sizeOfFiles(prev))
    session.delete(id)
  }
  session.set(id, files)
  totalSessionBytes += sizeOfFiles(files)
  if (session.size <= SESSION_MAX && totalSessionBytes <= MEMORY_BYTES) return
  for (const [key, entry] of [...session.entries()]) {
    if (session.size <= SESSION_MAX && totalSessionBytes <= MEMORY_BYTES) break
    if (restorableIds.has(key)) {
      session.delete(key)
      totalSessionBytes = Math.max(0, totalSessionBytes - sizeOfFiles(entry))
    }
  }
}
export function sessionDelete(id: string) {
  const prev = session.get(id)
  if (prev) {
    totalSessionBytes = Math.max(0, totalSessionBytes - sizeOfFiles(prev))
    session.delete(id)
  }
}
export function sessionClear() {
  session.clear()
  totalSessionBytes = 0
}
