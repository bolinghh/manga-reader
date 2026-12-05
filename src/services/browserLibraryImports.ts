import type { Ref } from 'vue'
import type { Comic, ComicFormat, ImportResult } from '../types'
import { groupInputBooks, makeContentSignature, makeSourceKey, naturalCompare, emptyResult, durabilityFor } from '../utils/library'
import { isImage, SINGLE_RE, classify } from '../utils/libraryFormats'
import { isArchive, archiveSupported } from './archive'
import { safePut, persistArchive, persistBlobs } from './libraryPersistence'
import { archiveDetails, makeCoverFor } from './libraryCovers'
import { restorableIds, session, sessionSet } from './librarySessionCache'

type NewComic = Omit<Comic, 'id' | 'addedAt' | 'lastReadAt' | 'lastPosition' | 'tags'> & { tags?: string[] }
export function createBrowserLibraryImports(comics: Ref<Comic[]>, addComic: (meta: NewComic) => Promise<Comic>) {
  function existingBrowserComic(sourceKey: string, filePaths: string[] = [], files: File[] = []) {
    const keys = new Set([sourceKey])
    if (files.length) {
      const size = files.reduce((sum, file) => sum + file.size, 0)
      const modified = Math.max(...files.map((file) => file.lastModified))
      keys.add(makeSourceKey(filePaths[0], size, modified, filePaths))
      const groups = groupInputBooks(files)
      if (groups.length === 1) keys.add(makeSourceKey(groups[0].sourcePath, size, modified, filePaths))
      if (files.length === 1 && SINGLE_RE.test(files[0].name)) keys.add(makeSourceKey(filePaths[0], size, modified))
    }
    const exact = comics.value.find((comic) => comic.sourceKey && keys.has(comic.sourceKey))
    if (exact) return exact
    // Single-folder and batch imports historically used different keys for identical files.
    // Match the complete saved manifest when recovering an old browser book.
    const paths = [...filePaths].sort(naturalCompare)
    if (!paths.some((path) => path.includes('/'))) return undefined
    return comics.value.find((comic) => {
      if (!['input', 'web-cache'].includes(comic.source.type) || restorableIds.has(comic.id)) return false
      const saved = [...(comic.source.filePaths || [])].sort(naturalCompare)
      return saved.length === paths.length && saved.every((path, index) => path === paths[index])
    })
  }

  function alreadySaved(comic: Comic | undefined) {
    return comic && (!['input', 'web-cache'].includes(comic.source.type)
      || (restorableIds.has(comic.id) && comic.source.status === 'available'))
  }

  async function addOrRestoreBrowserComic(meta: Parameters<typeof addComic>[0], existing?: Comic) {
    if (!existing) return addComic(meta)
    existing.source = { ...meta.source, status: 'available' }
    existing.sourceKey = meta.sourceKey
    existing.contentSignature = meta.sourceKey
    existing.totalPages = meta.totalPages || existing.totalPages
    if (existing.totalPages) existing.lastPosition = Math.min(existing.lastPosition, existing.totalPages)
    await safePut(existing)
    return existing
  }

  async function saveBrowserImport(comic: Comic, files: File[], archive?: File) {
    if (!archive) sessionSet(comic.id, files)
    const persisted = archive ? await persistArchive(comic.id, archive) : await persistBlobs(comic.id, files)
    if (persisted) restorableIds.add(comic.id)
    else restorableIds.delete(comic.id)
    if (archive) {
      session.delete(comic.id)
      comic.source.archive = persisted ? undefined : archive
    } else sessionSet(comic.id, files)
    // A live session is readable even if storage is full; load() rechecks actual cache availability.
    comic.source.status = 'available'
    comic.source.files = []
    await safePut(comic)
    return persisted
  }

  async function relinkBrowserFiles(id: string, fileList: FileList): Promise<ImportResult> {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic || !['input', 'web-cache'].includes(comic.source.type)) throw new Error('此书目不是浏览器文件来源。')
    const selected = Array.from(fileList)
    const archive = selected.find((file) => isArchive(file.name))
    let files: File[]
    if (archive && !comic.source.filePaths?.length) {
      if (makeSourceKey(archive.webkitRelativePath || archive.name, archive.size, archive.lastModified) !== comic.sourceKey) {
        throw new Error('所选压缩包与原书来源不匹配，请选择原来的文件。')
      }
      if (archive.size > 500 * 1024 * 1024) throw new Error('压缩包超过 500MB，请使用桌面版按页读取。')
      const details = await archiveDetails(archive)
      if (!details.totalPages || (comic.totalPages && details.totalPages !== comic.totalPages)) throw new Error('所选内容的页数与原书不匹配，未进行关联。')
      comic.contentSignature = makeSourceKey(archive.webkitRelativePath || archive.name, archive.size, archive.lastModified)
      const persisted = await saveBrowserImport(comic, [], archive)
      return { added: [comic], skipped: [], failed: [], durability: persisted ? 'permanent' : 'session' }
    } else {
      files = selected.filter((file) => comic.format === 'images' ? isImage(file.name) : /\.pdf$/i.test(file.name))
        .sort((a, b) => naturalCompare(a.name, b.name))
      const expected = [...(comic.source.filePaths || [])].sort(naturalCompare)
      const actual = files.map((file) => file.webkitRelativePath || file.name).sort(naturalCompare)
      // A chapter imported through a parent folder can later be selected directly.
      // Preserve its folder name and full page structure while ignoring only common ancestors.
      const manifest = (paths: string[]) => {
        const parts = paths.map((path) => path.replace(/\\/g, '/').split('/'))
        let prefix = 0
        while (parts.length && parts.every((part) => part.length > prefix + 1 && part[prefix] === parts[0][prefix])) prefix++
        return { folder: parts[0]?.[prefix - 1] || '', pages: parts.map((part) => part.slice(prefix).join('/')) }
      }
      const saved = manifest(expected), chosen = manifest(actual)
      if (expected.length ? saved.folder !== chosen.folder || saved.pages.length !== chosen.pages.length || saved.pages.some((path, index) => path !== chosen.pages[index])
        : files.length !== 1 || makeSourceKey(actual[0], files[0].size, files[0].lastModified) !== comic.sourceKey) {
        throw new Error('所选文件与原书页清单不匹配，请选择原来的目录或文件。')
      }
    }
    if (!files.length || (comic.format === 'images' && comic.totalPages && files.length !== comic.totalPages)) {
      throw new Error('所选内容的页数与原书不匹配，未进行关联。')
    }
    comic.contentSignature = archive
      ? makeSourceKey(archive.webkitRelativePath || archive.name, archive.size, archive.lastModified)
      : makeContentSignature(files.reduce((sum, file) => sum + file.size, 0), Math.max(...files.map((file) => file.lastModified)), files.map((file) => file.webkitRelativePath || file.name))
    const persisted = await saveBrowserImport(comic, files, archive)
    const result = emptyResult()
    result.added.push(comic)
    result.durability = persisted ? 'permanent' : 'session'
    return result
  }

  async function importInputFiles(fileList: FileList): Promise<ImportResult> {
    const result = emptyResult()
    const files = Array.from(fileList)
    // 压缩包优先（CBZ / CBR）
    const archive = files.find((f) => isArchive(f.name))
    if (archive) return importArchive(archive)
    const single = files.find((f) => SINGLE_RE.test(f.name))
    if (single) {
      const format = classify(single.name) as ComicFormat
      const title = single.name.replace(SINGLE_RE, '')
      const cover = await makeCoverFor(format, [single])
      const sourceKey = makeSourceKey(single.webkitRelativePath || single.name, single.size, single.lastModified)
      const existing = existingBrowserComic(sourceKey, [single.webkitRelativePath || single.name], [single])
      if (alreadySaved(existing)) {
        result.skipped.push({ name: single.name, reason: '同一来源已在书库中' })
        return result
      }
      const comic = await addOrRestoreBrowserComic({ title, format, cover, sourceKey, source: { type: 'web-cache', files: [single], filePaths: [single.webkitRelativePath || single.name], status: 'available' }, tags: [format] }, existing)
      const persisted = await saveBrowserImport(comic, [single])
      result.added.push(comic)
      result.durability = persisted ? 'permanent' : 'session'
      return result
    }
    const images = files.filter((f) => isImage(f.name)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    if (images.length) {
      const titleBase = images[0].webkitRelativePath?.split('/')[0] || '未命名漫画'
      const cover = await makeCoverFor('images', images)
      const relativePages = images.map((file) => file.webkitRelativePath || file.name)
      const sourceKey = makeSourceKey(relativePages[0] || titleBase, images.reduce((sum, file) => sum + file.size, 0), Math.max(...images.map((file) => file.lastModified)), relativePages)
      const existing = existingBrowserComic(sourceKey, relativePages, images)
      if (alreadySaved(existing)) {
        result.skipped.push({ name: titleBase, reason: '同一来源已在书库中' })
        return result
      }
      const comic = await addOrRestoreBrowserComic({
        title: titleBase,
        format: 'images',
        cover,
        sourceKey,
        source: { type: 'web-cache', files: images, filePaths: relativePages, status: 'available' },
        totalPages: images.length,
        tags: ['images'],
      }, existing)
      const persisted = await saveBrowserImport(comic, images)
      result.added.push(comic)
      result.durability = persisted ? 'permanent' : 'session'
      return result
    }
    result.failed.push({ name: files[0]?.name || '所选内容', reason: '没有找到受支持的图片、PDF 或压缩包', retryable: true })
    result.durability = 'failed'
    return result
  }

  // ---- Import a comic archive (CBZ / CBR) ----
  async function importArchive(file: File): Promise<ImportResult> {
    const result = emptyResult()
    if (!archiveSupported(file.name)) {
      result.failed.push({ name: file.name, reason: '暂不支持该格式，仅支持 CBZ/ZIP 和 CBR/RAR', retryable: false })
      result.durability = 'failed'
      return result
    }
    if (file.size > 500 * 1024 * 1024) {
      result.failed.push({ name: file.name, reason: '压缩包超过 500MB。请在桌面版使用“导入 → 选择本机文件”，以按页读取，避免整包占用内存。', retryable: true })
      result.durability = 'failed'
      return result
    }
    const sourceKey = makeSourceKey(file.webkitRelativePath || file.name, file.size, file.lastModified)
    const existing = existingBrowserComic(sourceKey)
    if (alreadySaved(existing)) {
      result.skipped.push({ name: file.name, reason: '同一来源已在书库中' })
      return result
    }
    let details: Awaited<ReturnType<typeof archiveDetails>>
    try {
      details = await archiveDetails(file)
    } catch (e: any) {
      console.error('[archive] 解压失败:', e)
      result.failed.push({ name: file.name, reason: e?.message || '压缩包损坏或无法读取', retryable: true })
      result.durability = 'failed'
      return result
    }
    if (!details.totalPages) {
      result.failed.push({ name: file.name, reason: '压缩包内没有找到图片', retryable: false })
      result.durability = 'failed'
      return result
    }
    const title = file.name.replace(/\.(cbz|cbr|zip|rar)$/i, '')
    const comic = await addOrRestoreBrowserComic({
      title,
      format: 'images',
      cover: details.cover,
      sourceKey,
      source: { type: 'web-cache', files: [], status: 'available' },
      totalPages: details.totalPages,
      tags: ['images'],
    }, existing)
    // 只持久化原始压缩包一个文件(非解压后的全部图片), 刷新时 resolveFiles 再解压, 省 IndexedDB 空间
    const persisted = await saveBrowserImport(comic, [], file)
    result.added.push(comic)
    result.durability = persisted ? 'permanent' : 'session'
    return result
  }

  // ---- Batch import a folder (recursive via webkitdirectory) ----
  async function batchImportFromInput(fileList: FileList): Promise<ImportResult> {
    const result = emptyResult()
    const persistence: boolean[] = []
    const files = Array.from(fileList)

    // 1) 归档文件 -> 每本一个漫画
    const archives = files.filter((f) => isArchive(f.name))
    for (const ar of archives) {
      const imported = await importArchive(ar)
      result.added.push(...imported.added)
      result.skipped.push(...imported.skipped)
      result.failed.push(...imported.failed)
      if (imported.added.length) persistence.push(imported.durability === 'permanent')
    }

    // 2) 其余（图片 / 单文件）按原有逻辑建库
    const books = groupInputBooks(files.filter((file) => !isArchive(file.name)))
    for (const b of books) {
      const dk = makeSourceKey(b.sourcePath, b.files.reduce((sum, file) => sum + file.size, 0), Math.max(...b.files.map((file) => file.lastModified)), b.files.map((file) => file.webkitRelativePath || file.name))
      const filePaths = b.files.map((file) => file.webkitRelativePath || file.name)
      const existing = existingBrowserComic(dk, filePaths, b.files)
      if (alreadySaved(existing)) {
        result.skipped.push({ name: b.title, reason: '同一来源已在书库中' })
        continue
      }
      const cover = await makeCoverFor(b.format as ComicFormat, b.files)
      const comic = await addOrRestoreBrowserComic({
        title: b.title,
        format: b.format,
        cover,
        sourceKey: dk,
        source: {
          type: 'web-cache',
          files: b.files,
          filePaths,
          status: 'available',
        },
        totalPages: b.format === 'images' ? b.files.length : undefined,
        tags: [b.format],
      }, existing)
      persistence.push(await saveBrowserImport(comic, b.files))
      result.added.push(comic)
    }
    result.durability = result.failed.length && !result.added.length ? 'failed' : durabilityFor(persistence)
    return result
  }


  return { importInputFiles, importArchive, batchImportFromInput, relinkBrowserFiles }
}
