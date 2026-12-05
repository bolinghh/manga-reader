import { ref, computed, watch } from 'vue'
import { defineStore } from 'pinia'
import type { Bookmark, Comic, ComicFormat, ComicSource, ImportResult, ReadingSession } from '../types'
import { makeContentSignature, makeSourceId, makeSourceKey, naturalCompare } from '../utils/library'
import { isNativeDirectory, nativeAvailable, nativeFileInfo, pickNativeDirectory, pickNativeFiles, readNativeAsFile, scanNativeDirectory, type NativeBookCandidate } from '../services/nativeFiles'
import { remove as removeNativeFile } from '@tauri-apps/plugin-fs'
import { clearNativeReaderCache, closeNativeReaderFiles, openNativeReaderSource, readNativeComicInfo } from '../services/nativeReader'
import { clearAllTranslations, clearBookTranslations } from '../services/translationCache'
import { clearBrowserPages, deleteBrowserPages } from '../services/browserPageCache'
import { sourceWasChanged } from '../utils/sourceChanges'
import { db, safePut, toPersistable } from '../services/libraryPersistence'
import { makeCover } from '../services/libraryCovers'
import { session, sessionGet, restorableIds } from '../services/librarySessionCache'
import { classify, isImage, byName, mimeForImage, SINGLE_RE } from '../utils/libraryFormats'
import { createBrowserLibraryImports } from '../services/browserLibraryImports'
import { resolveFiles } from '../services/readerSources'
import { emptyResult } from '../utils/library'

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
// Human label for tag chips (the DB stores the raw format key e.g. "images").
export const TAG_LABELS: Record<string, string> = {
  images: '图片',
  pdf: 'PDF',
}
export function tagLabel(t: string): string {
  return TAG_LABELS[t] ?? t
}

// Series grouping: strip a trailing chapter/volume marker so "蓝锁 第001话" and
// "蓝锁 第002话" collapse under the same series "蓝锁".
const SERIES_RE = /[\s\-_#·]*(?:第\s*|No\.?\s*|no\.?\s*)?\d+[\s]*[话卷期集回章节册]?$/i
export function seriesOf(title: string): string {
  const s = title.replace(SERIES_RE, '').trim()
  return s || title
}
// Extract the trailing chapter number for in-series ordering.
export function chapterNum(title: string): number {
  const nums = title.match(/\d+/g)
  return nums ? parseInt(nums[nums.length - 1], 10) : 0
}

const SESSION_HISTORY_MAX = 30

export const useLibrary = defineStore('library', () => {
  const comics = ref<Comic[]>([])
  const bookmarks = ref<Bookmark[]>([])
  const query = ref('')
  const activeTag = ref<string | null>(null)
  const shelfFilter = ref<'all' | 'unread' | 'reading' | 'completed' | 'favorite' | 'source-issues'>('all')
  const sortMode = ref<'recent' | 'imported' | 'title' | 'progress' | 'series'>('recent')
  // 排序/筛选持久化: 刷新后保留用户的视图选择(query/activeTag 属临时搜索, 不持久化)
  const VIEW_PREF_KEY = 'mangareader.viewPrefs'
  try {
    const saved = JSON.parse(localStorage.getItem(VIEW_PREF_KEY) || '{}') as { shelfFilter?: typeof shelfFilter.value; sortMode?: typeof sortMode.value }
    if (saved.shelfFilter && ['all', 'unread', 'reading', 'completed', 'favorite', 'source-issues'].includes(saved.shelfFilter)) shelfFilter.value = saved.shelfFilter
    if (saved.sortMode && ['recent', 'imported', 'title', 'progress', 'series'].includes(saved.sortMode)) sortMode.value = saved.sortMode
  } catch {
    /* 损坏的偏好忽略即可 */
  }
  watch([shelfFilter, sortMode], () => {
    try {
      localStorage.setItem(VIEW_PREF_KEY, JSON.stringify({ shelfFilter: shelfFilter.value, sortMode: sortMode.value }))
    } catch {
      /* 隐私模式等写失败不影响使用 */
    }
  })
  const scanning = ref(false)
  const coverUrls = new Map<string, { url: string; uses: number }>()
  const coverPending = new Map<string, Promise<string>>()

  async function acquireCoverUrl(comicId: string, fallback?: string) {
    const cached = coverUrls.get(comicId)
    if (cached) {
      cached.uses++
      return cached.url
    }
    const pending = coverPending.get(comicId)
    if (pending) {
      const url = await pending
      const loaded = coverUrls.get(comicId)
      if (loaded) loaded.uses++
      return url
    }
    const task = (async () => {
      const record = await db.covers.get(comicId)
      if (!record?.blob) return fallback || ''
      const url = URL.createObjectURL(record.blob)
      coverUrls.set(comicId, { url, uses: 1 })
      return url
    })().finally(() => coverPending.delete(comicId))
    coverPending.set(comicId, task)
    return task
  }

  function releaseCoverUrl(comicId: string) {
    const cached = coverUrls.get(comicId)
    if (!cached) return
    cached.uses--
    if (cached.uses <= 0) {
      URL.revokeObjectURL(cached.url)
      coverUrls.delete(comicId)
    }
  }

  async function coverDataUrl(comic: Comic) {
    if (comic.cover) return comic.cover
    const record = await db.covers.get(comic.id)
    if (!record?.blob) return undefined
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(record.blob)
    })
  }

  const filtered = computed(() => {
    const needle = query.value.trim().toLowerCase()
    const result = comics.value
      .filter((c) => (needle ? c.title.toLowerCase().includes(needle) || (c.series || '').toLowerCase().includes(needle) || (c.author || '').toLowerCase().includes(needle) || c.tags.some(t => t.toLowerCase().includes(needle)) : true))
      .filter((c) => (activeTag.value ? c.tags.includes(activeTag.value) : true))
      .filter((c) => {
        if (shelfFilter.value === 'unread') return c.lastReadAt <= 0
        if (shelfFilter.value === 'reading') return c.lastReadAt > 0 && (!c.totalPages || c.lastPosition < c.totalPages)
        if (shelfFilter.value === 'completed') return !!c.totalPages && c.lastPosition >= c.totalPages
        if (shelfFilter.value === 'favorite') return !!c.favorite
        if (shelfFilter.value === 'source-issues') return !!c.source.status && c.source.status !== 'available'
        return true
      })
    return result.sort((a, b) => {
      if (sortMode.value === 'imported') return b.addedAt - a.addedAt
      if (sortMode.value === 'title') return a.title.localeCompare(b.title, undefined, { numeric: true })
      if (sortMode.value === 'progress') return (b.totalPages ? b.lastPosition / b.totalPages : 0) - (a.totalPages ? a.lastPosition / a.totalPages : 0)
      if (sortMode.value === 'series') return (a.series || seriesOf(a.title)).localeCompare(b.series || seriesOf(b.title), undefined, { numeric: true }) || chapterNum(a.title) - chapterNum(b.title)
      return b.lastReadAt - a.lastReadAt || b.addedAt - a.addedAt
    })
  })

  const allTags = computed(() => {
    const s = new Set<string>()
    comics.value.forEach((c) => c.tags.forEach((t) => s.add(t)))
    return [...s]
  })

  const recent = computed(() => [...comics.value].filter((c) => c.lastReadAt > 0).sort((a, b) => b.lastReadAt - a.lastReadAt).slice(0, 6))

  async function load() {
    const [loaded, savedBookmarks, cachedIds] = await Promise.all([
      db.comics.toArray(), db.bookmarks.toArray(), db.blobs.toCollection().primaryKeys(),
    ])
    const cached = new Set(cachedIds)
    for (const comic of loaded) {
      const source = comic.source
      if (source.type === 'input' || source.type === 'web-cache') {
        const liveArchive = comics.value.find(item => item.id === comic.id)?.source.archive
        if (liveArchive) source.archive = liveArchive
        const readable = cached.has(comic.id) || !!sessionGet(comic.id)?.length || !!liveArchive
        if (cached.has(comic.id)) restorableIds.add(comic.id)
        else restorableIds.delete(comic.id)
        const status = readable ? 'available' : 'missing'
        if (source.status !== status) {
          source.status = status
          await safePut(comic)
        }
      } else if (source.type === 'fsa-dir' || source.type === 'fsa-file') {
        // Handles are intentionally omitted from metadata. Keep live handles if load is called again.
        const live = comics.value.find((item) => item.id === comic.id)?.source
        if (live?.dirHandle || live?.fileHandles?.length) comic.source = live
        else source.status = 'permission-required'
      }
    }
    comics.value = loaded
    bookmarks.value = savedBookmarks
  }

  async function addComic(meta: Omit<Comic, 'id' | 'addedAt' | 'lastReadAt' | 'lastPosition' | 'tags'> & { tags?: string[] }) {
    const comic: Comic = {
      id: uid(),
      addedAt: Date.now(),
      lastReadAt: 0,
      lastPosition: 0,
      tags: meta.tags || [],
      ...meta,
    }
    comic.sourceKey ||= makeSourceKey(
      comic.source.rootPath || comic.source.path || comic.source.dirPath || comic.source.filePaths?.join('|') || `${comic.title}|${comic.format}|${comic.addedAt}`,
      0,
      0,
      comic.source.pagePaths,
    )
    const sourcePath = comic.source.rootPath || comic.source.path || comic.source.dirPath || comic.source.filePaths?.join('|') || `${comic.title}|${comic.format}`
    comic.sourceId ||= makeSourceId(sourcePath)
    comic.contentSignature ||= comic.sourceKey
    // 落盘: 剥离句柄/不可克隆内容; 内存: 保留完整副本(含句柄/File[])供本次会话读取
    await safePut(comic)
    comics.value = [comic, ...comics.value]
    return comic
  }

  async function removeComic(id: string) {
    await clearBookTranslations(id, true)
    const removed = comics.value.find((comic) => comic.id === id)
    const sourcePath = removed?.source.rootPath || removed?.source.path
    if (sourcePath) await clearNativeReaderCache(sourcePath).catch(() => undefined)
    await db.comics.delete(id)
    await db.bookmarks.where('comicId').equals(id).delete()
    try { await db.blobs.delete(id) } catch { /* ignore */ }
    await deleteBrowserPages(id).catch(() => undefined)
    try { await db.covers.delete(id) } catch { /* ignore */ }
    try { await db.readingSessions.where('comicId').equals(id).delete() } catch { /* ignore */ }
    const cover = coverUrls.get(id)
    if (cover) URL.revokeObjectURL(cover.url)
    coverUrls.delete(id)
    session.delete(id)
    restorableIds.delete(id)
    // 就地过滤而非从 db 重载: 保留"仅存在于内存、尚未成功落盘"的条目(如导入时 IndexedDB 写失败),
    // 否则这些条目会从书架上凭空消失。书签同理。
    comics.value = comics.value.filter((comic) => comic.id !== id)
    bookmarks.value = bookmarks.value.filter((bookmark) => bookmark.comicId !== id)
  }

  async function touch(id: string, position?: number, totalPages?: number) {
    const c = comics.value.find((x) => x.id === id)
    if (!c) return
    c.lastReadAt = Date.now()
    if (position !== undefined) c.lastPosition = position
    if (totalPages !== undefined) c.totalPages = totalPages
    await safePut(c)
  }

  async function addTag(id: string, tag: string) {
    const c = comics.value.find((x) => x.id === id)
    if (!c || !tag || c.tags.includes(tag)) return
    c.tags.push(tag)
    await safePut(c)
  }

  async function updateComic(id: string, patch: Pick<Comic, 'title' | 'tags'> & { series?: string; author?: string; summary?: string; cover?: string }) {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic) return false
    comic.title = patch.title.trim() || comic.title
    comic.tags = [...new Set(patch.tags.map((tag) => tag.trim()).filter(Boolean))]
    comic.series = patch.series?.trim() || undefined
    if (patch.author !== undefined) comic.author = patch.author.trim() || undefined
    if (patch.summary !== undefined) comic.summary = patch.summary.trim() || undefined
    if (patch.cover !== undefined) comic.cover = patch.cover
    return safePut(comic)
  }

  // 批量修改: 对多本漫画同时增/删标签, 可选统一设置系列(批量整理用)
  async function updateComics(ids: string[], patch: { addTags?: string[]; removeTags?: string[]; series?: string }) {
    const add = (patch.addTags || []).map((tag) => tag.trim()).filter(Boolean)
    const remove = new Set((patch.removeTags || []).map((tag) => tag.trim()).filter(Boolean))
    let count = 0
    for (const id of ids) {
      const comic = comics.value.find((item) => item.id === id)
      if (!comic) continue
      const next = new Set(comic.tags.filter((tag) => !remove.has(tag)))
      add.forEach((tag) => next.add(tag))
      comic.tags = [...next]
      if (patch.series !== undefined) comic.series = patch.series.trim() || undefined
      await safePut(comic)
      count++
    }
    return count
  }

  async function resetProgress(id: string) {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic) return
    comic.lastPosition = 0
    comic.lastReadAt = 0
    await safePut(comic)
  }

  async function toggleFavorite(id: string) {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic) return
    comic.favorite = !comic.favorite
    await safePut(comic)
  }

  async function markSourcesChanged(root: string, paths: string[]) {
    const invalidated = new Set<string>()
    for (const comic of comics.value) {
      const location = comic.source.rootPath || comic.source.path || ''
      if (!sourceWasChanged(location, root, paths)) continue
      const originalLocation = comic.source.rootPath || comic.source.path
      if (originalLocation && !invalidated.has(originalLocation)) {
        invalidated.add(originalLocation)
        await clearNativeReaderCache(originalLocation).catch(() => undefined)
      }
      comic.source.status = 'content-changed'
      await safePut(comic)
    }
  }

  // 阅读会话用于统计; 每本只保留最近 SESSION_HISTORY_MAX 条, 防止 IndexedDB 无界增长
  async function pruneReadingSessions(comicId: string) {
    try {
      const rows = await db.readingSessions.where('comicId').equals(comicId).toArray()
      if (rows.length <= SESSION_HISTORY_MAX) return
      rows.sort((a, b) => b.startedAt - a.startedAt)
      const stale = rows.slice(SESSION_HISTORY_MAX).map((row) => row.id)
      if (stale.length) await db.readingSessions.bulkDelete(stale)
    } catch {
      /* 裁剪失败不影响阅读主流程 */
    }
  }

  async function beginReadingSession(comicId: string, startPosition: number) {
    const entry: ReadingSession = { id: uid(), comicId, startedAt: Date.now(), endedAt: 0, startPosition, endPosition: startPosition }
    await db.readingSessions.put(entry)
    void pruneReadingSessions(comicId)
    return entry.id
  }

  async function finishReadingSession(id: string, endPosition: number) {
    const entry = await db.readingSessions.get(id)
    if (!entry) return
    entry.endedAt = Date.now()
    entry.endPosition = endPosition
    await db.readingSessions.put(entry)
  }

  // 聚合 readingSessions 得到阅读统计(总时长/连续天数/本周/翻页数/最近7天)
  interface ReadingStats {
    totalMs: number
    sessionCount: number
    avgSessionMs: number
    streakDays: number
    weekMs: number
    weekSessions: number
    pagesTurned: number
    comicsTouched: number
    daily: { label: string; dayKey: string; ms: number }[]
    heatmap: { date: string; label: string; ms: number; level: 0 | 1 | 2 | 3 | 4 }[]
    topComics: { comicId: string; title: string; ms: number; pages: number }[]
  }
  async function readingStats(): Promise<ReadingStats> {
    const rows = await db.readingSessions.toArray()
    const DAY = 86400000
    const MIN_MS = 3000 // 过滤误开(<3s)
    const MAX_MS = 6 * 3600 * 1000 // 过滤挂机(>6h)
    const durationOf = (r: ReadingSession) => Math.max(0, (r.endedAt || r.startedAt) - r.startedAt)
    const valid = rows.filter((r) => durationOf(r) >= MIN_MS && durationOf(r) <= MAX_MS)
    const totalMs = valid.reduce((sum, r) => sum + durationOf(r), 0)
    const avgSessionMs = valid.length ? Math.round(totalMs / valid.length) : 0
    const pagesTurned = valid.reduce((sum, r) => sum + Math.abs((r.endPosition || 0) - (r.startPosition || 0)), 0)
    const comicsTouched = new Set(valid.map((r) => r.comicId)).size

    const dayMsMap = new Map<string, number>()
    for (const r of valid) {
      const k = new Date(r.startedAt).toDateString()
      dayMsMap.set(k, (dayMsMap.get(k) || 0) + durationOf(r))
    }

    const dayKeys = new Set(dayMsMap.keys())
    const cursor = new Date()
    cursor.setHours(0, 0, 0, 0)
    if (!dayKeys.has(cursor.toDateString())) cursor.setTime(cursor.getTime() - DAY) // 今天未读则从昨天起算
    let streakDays = 0
    while (dayKeys.has(cursor.toDateString())) {
      streakDays++
      cursor.setTime(cursor.getTime() - DAY)
    }

    const now = new Date()
    const weekStart = new Date(now)
    weekStart.setHours(0, 0, 0, 0)
    weekStart.setTime(weekStart.getTime() - ((weekStart.getDay() + 6) % 7) * DAY) // 周一为一周起点
    const weekRows = valid.filter((r) => r.startedAt >= weekStart.getTime())

    // 最近 7 天(含今天)每日时长
    const daily: { label: string; dayKey: string; ms: number }[] = []
    const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六']
    for (let offset = 6; offset >= 0; offset--) {
      const day = new Date()
      day.setHours(0, 0, 0, 0)
      day.setTime(day.getTime() - offset * DAY)
      const key = day.toDateString()
      const ms = dayMsMap.get(key) || 0
      daily.push({ label: offset === 0 ? '今天' : WEEKDAY[day.getDay()], dayKey: key, ms })
    }

    // 近 8 周（56 天）热力图
    const heatmap: { date: string; label: string; ms: number; level: 0 | 1 | 2 | 3 | 4 }[] = []
    for (let offset = 55; offset >= 0; offset--) {
      const day = new Date()
      day.setHours(0, 0, 0, 0)
      day.setTime(day.getTime() - offset * DAY)
      const ms = dayMsMap.get(day.toDateString()) || 0
      const level: 0 | 1 | 2 | 3 | 4 = ms === 0 ? 0 : ms < 10 * 60000 ? 1 : ms < 30 * 60000 ? 2 : ms < 60 * 60000 ? 3 : 4
      const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
      heatmap.push({ date, label: `${day.getMonth() + 1}/${day.getDate()}`, ms, level })
    }

    // 最常阅读 Top 5 漫画
    const byComic = new Map<string, { ms: number; pages: number }>()
    for (const r of valid) {
      const cur = byComic.get(r.comicId) || { ms: 0, pages: 0 }
      cur.ms += durationOf(r)
      cur.pages += Math.abs((r.endPosition || 0) - (r.startPosition || 0))
      byComic.set(r.comicId, cur)
    }
    const comicTitles = new Map(comics.value.map(c => [c.id, c.title]))
    const topComics = [...byComic.entries()]
      .filter(([id]) => comicTitles.has(id))
      .sort((a, b) => b[1].ms - a[1].ms)
      .slice(0, 5)
      .map(([comicId, info]) => ({ comicId, title: comicTitles.get(comicId)!, ms: info.ms, pages: info.pages }))

    return {
      totalMs,
      sessionCount: valid.length,
      avgSessionMs,
      streakDays,
      weekMs: weekRows.reduce((sum, r) => sum + durationOf(r), 0),
      weekSessions: weekRows.length,
      pagesTurned,
      comicsTouched,
      daily,
      heatmap,
      topComics,
    }
  }

  // 记住每本漫画的单页/双页模式 (纯字符串, 可结构化克隆, 不会触发 DataCloneError)
  async function setPageMode(id: string, mode: 'single' | 'double') {
    const c = comics.value.find((x) => x.id === id)
    if (!c || c.pageMode === mode) return
    c.pageMode = mode
    await safePut(c)
  }

  // 记住每本漫画双页铺开方向 (ltr 从左往右 / rtl 从右往左)
  async function setPageDir(id: string, dir: 'ltr' | 'rtl') {
    const c = comics.value.find((x) => x.id === id)
    if (!c || c.pageDir === dir) return
    c.pageDir = dir
    await safePut(c)
  }

  // 记住每本漫画的翻页适应模式 (width 适应宽 / height 适应高 / actual 原大)
  async function setFitMode(id: string, fit: 'width' | 'height' | 'actual') {
    const c = comics.value.find((x) => x.id === id)
    if (!c || c.fit === fit) return
    c.fit = fit
    await safePut(c)
  }

  // 记住每本漫画的阅读方式 (page 翻页 / webtoon 竖向滚动)
  async function setReadMode(id: string, mode: 'page' | 'webtoon') {
    const c = comics.value.find((x) => x.id === id)
    if (!c || c.readMode === mode) return
    c.readMode = mode
    await safePut(c)
  }

  async function setSpreadOffset(id: string, offset: 0 | 1) {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic || comic.spreadOffset === offset) return
    comic.spreadOffset = offset
    await safePut(comic)
  }

  async function setRotation(id: string, rotation: 0 | 90 | 180 | 270) {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic || comic.rotation === rotation) return
    comic.rotation = rotation
    await safePut(comic)
  }

  async function setAutoSpread(id: string, enabled: boolean) {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic || !!comic.autoSpread === enabled) return
    comic.autoSpread = enabled
    await safePut(comic)
  }

  async function setAutoCrop(id: string, enabled: boolean) {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic || comic.autoCrop === enabled) return
    comic.autoCrop = enabled
    await safePut(comic)
  }

  async function addBookmark(comicId: string, position: number, label?: string) {
    const b: Bookmark = { id: uid(), comicId, position, label, createdAt: Date.now() }
    try {
      await db.bookmarks.put(b)
      bookmarks.value = await db.bookmarks.toArray()
    } catch (e: any) {
      console.error('[library] 书签落盘失败(已忽略):', e)
    }
  }
  async function removeBookmark(id: string) {
    await db.bookmarks.delete(id)
    bookmarks.value = await db.bookmarks.toArray()
  }
  async function updateBookmark(id: string, label: string) {
    const bookmark = bookmarks.value.find((item) => item.id === id)
    if (!bookmark) return
    bookmark.label = label.trim() || undefined
    await db.bookmarks.put(bookmark)
    bookmarks.value = await db.bookmarks.toArray()
  }
  const bookmarksFor = (comicId: string) => bookmarks.value.filter((b) => b.comicId === comicId)

  const { importInputFiles, importArchive, batchImportFromInput, relinkBrowserFiles } = createBrowserLibraryImports(comics, addComic)

  async function importNativeCandidate(candidate: NativeBookCandidate, result: ImportResult) {
    const sourceKey = makeSourceKey(candidate.sourcePath, candidate.size, candidate.modified, candidate.paths)
    if (comics.value.some((comic) => comic.sourceKey === sourceKey)) {
      result.skipped.push({ name: candidate.title, reason: '同一来源已在书库中' })
      return
    }
    try {
      if (candidate.kind === 'images') {
        const info = await readNativeComicInfo(candidate.sourcePath)
        const extraTags = [
          ...(info?.genre ? info.genre.split(/[,，/]/) : []),
          ...(info?.tags ? info.tags.split(/[,，/]/) : []),
        ].map(t => t.trim()).filter(Boolean)
        const coverFile = await readNativeAsFile(candidate.paths[0], mimeForImage(candidate.paths[0]))
        const comic = await addComic({
          title: info?.title?.trim() || candidate.title,
          series: info?.series?.trim() || undefined,
          author: info?.writer?.trim() || info?.penciller?.trim() || undefined,
          summary: info?.summary?.trim() || undefined,
          language: info?.languageIso?.trim() || undefined,
          pageDir: info?.manga && /^(yes|yesandrighttoleft)$/i.test(info.manga.trim()) ? 'rtl' : undefined,
          format: 'images',
          cover: await makeCover(coverFile),
          sourceKey,
          sourceId: makeSourceId(candidate.sourcePath),
          contentSignature: makeContentSignature(candidate.size, candidate.modified, candidate.paths),
          source: { type: 'native-dir', rootPath: candidate.sourcePath, pagePaths: candidate.paths, signature: sourceKey, status: 'available' },
          totalPages: candidate.paths.length,
          tags: [...new Set(['images', ...extraTags])],
        })
        result.added.push(comic)
        return
      }
      if (candidate.kind === 'pdf') {
        const resources = await openNativeReaderSource(candidate.sourcePath)
        let cover: string | undefined
        try {
          const { pdfCover } = await import('../utils/pdfCover')
          cover = resources[0]?.kind === 'native-resource' ? await pdfCover(resources[0].url) : undefined
        } finally {
          await closeNativeReaderFiles(resources)
        }
        const comic = await addComic({
          title: candidate.title,
          format: 'pdf',
          cover,
          sourceKey,
          sourceId: makeSourceId(candidate.sourcePath),
          contentSignature: makeContentSignature(candidate.size, candidate.modified, candidate.paths),
          source: { type: 'native-file', path: candidate.sourcePath, signature: sourceKey, status: 'available' },
          tags: ['pdf'],
        })
        result.added.push(comic)
      } else {
        const [resources, info] = await Promise.all([
          openNativeReaderSource(candidate.sourcePath),
          readNativeComicInfo(candidate.sourcePath),
        ])
        try {
          if (!resources.length) throw new Error('压缩包内没有图片')
          const first = resources[0]
          if (first.kind !== 'native-resource') throw new Error('无法建立原生压缩包会话')
          const extraTags = [
            ...(info?.genre ? info.genre.split(/[,，/]/) : []),
            ...(info?.tags ? info.tags.split(/[,，/]/) : []),
          ].map(t => t.trim()).filter(Boolean)
          const coverFile = new File([await (await fetch(first.url)).blob()], first.name, { type: first.type })
          const comic = await addComic({
            title: info?.title?.trim() || candidate.title,
            series: info?.series?.trim() || undefined,
            author: info?.writer?.trim() || info?.penciller?.trim() || undefined,
            summary: info?.summary?.trim() || undefined,
            language: info?.languageIso?.trim() || undefined,
            pageDir: info?.manga && /^(yes|yesandrighttoleft)$/i.test(info.manga.trim()) ? 'rtl' : undefined,
            format: 'images',
            cover: await makeCover(coverFile),
            sourceKey,
            sourceId: makeSourceId(candidate.sourcePath),
            contentSignature: makeContentSignature(candidate.size, candidate.modified, candidate.paths),
            source: { type: 'native-file', path: candidate.sourcePath, signature: sourceKey, status: 'available' },
            totalPages: resources.length,
            tags: [...new Set(['images', ...extraTags])],
          })
          result.added.push(comic)
        } finally {
          await closeNativeReaderFiles(resources)
        }
      }
    } catch (error: any) {
      result.failed.push({ name: candidate.title, reason: error?.message || '无法读取原文件', retryable: true })
    }
  }

  async function importNativeDirectory(): Promise<ImportResult> {
    if (!nativeAvailable()) return emptyResult()
    const root = await pickNativeDirectory()
    if (!root) return emptyResult()
    return importNativeRoot(root)
  }

  async function importNativeRoot(root: string): Promise<ImportResult> {
    const result = emptyResult()
    scanning.value = true
    try {
      for (const candidate of await scanNativeDirectory(root)) await importNativeCandidate(candidate, result)
      result.durability = result.failed.length && !result.added.length ? 'failed' : 'permanent'
      return result
    } finally {
      scanning.value = false
    }
  }

  async function importNativeFiles(): Promise<ImportResult> {
    return importNativePaths(await pickNativeFiles())
  }

  async function importNativePaths(paths: string[]): Promise<ImportResult> {
    const result = emptyResult()
    for (const path of paths) {
      // 拖入/启动参数可能是目录: 交给目录扫描(递归收集图片目录与压缩包/PDF), 而不是当作单文件读取
      if (await isNativeDirectory(path)) {
        const sub = await importNativeRoot(path)
        result.added.push(...sub.added)
        result.skipped.push(...sub.skipped)
        result.failed.push(...sub.failed)
        continue
      }
      const info = await nativeFileInfo(path)
      await importNativeCandidate({
        rootPath: path,
        sourcePath: path,
        title: info.name.replace(/\.(pdf|cbz|zip|cbr|rar|cb7|7z)$/i, ''),
        kind: /\.pdf$/i.test(info.name) ? 'pdf' : 'archive',
        paths: [path],
        size: info.size,
        modified: info.modified,
      }, result)
    }
    result.durability = result.failed.length && !result.added.length ? 'failed' : 'permanent'
    return result
  }

  async function previewNativeRescan(id: string) {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic || comic.source.type !== 'native-dir' || !comic.source.rootPath) throw new Error('只有本机图片目录可以重新扫描。')
    const candidates = await scanNativeDirectory(comic.source.rootPath)
    const candidate = candidates.find((item) => item.sourcePath.toLocaleLowerCase() === comic.source.rootPath!.toLocaleLowerCase())
    if (!candidate) throw new Error('原目录不存在或已不再包含图片。')
    const before = comic.source.pagePaths || []
    const beforeSet = new Set(before.map((path) => path.toLocaleLowerCase()))
    const afterSet = new Set(candidate.paths.map((path) => path.toLocaleLowerCase()))
    return {
      candidate,
      added: candidate.paths.filter((path) => !beforeSet.has(path.toLocaleLowerCase())),
      removed: before.filter((path) => !afterSet.has(path.toLocaleLowerCase())),
    }
  }

  async function applyNativeRescan(id: string, candidate: NativeBookCandidate) {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic || comic.source.type !== 'native-dir') return
    comic.source.pagePaths = candidate.paths
    comic.source.status = 'available'
    comic.totalPages = candidate.paths.length
    comic.lastPosition = Math.min(comic.lastPosition, Math.max(0, candidate.paths.length - 1))
    comic.sourceKey = makeSourceKey(candidate.sourcePath, candidate.size, candidate.modified, candidate.paths)
    comic.sourceId = makeSourceId(candidate.sourcePath)
    comic.contentSignature = makeContentSignature(candidate.size, candidate.modified, candidate.paths)
    comic.source.signature = comic.sourceKey
    session.delete(id)
    await safePut(comic)
  }

  async function relinkSource(id: string) {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic) return false
    if (comic.source.type === 'native-dir') {
      const root = await pickNativeDirectory()
      if (!root) return false
      const candidates = await scanNativeDirectory(root)
      const oldNames = (comic.source.pagePaths || []).map((path) => path.split(/[\\/]/).pop() || '').sort(naturalCompare)
      const candidate = candidates.find((item) => {
        if (item.kind !== 'images' || item.paths.length !== oldNames.length) return false
        const names = item.paths.map((path) => path.split(/[\\/]/).pop() || '').sort(naturalCompare)
        return names.every((name, index) => name === oldNames[index])
      })
      if (!candidate) throw new Error('所选目录与原书页清单不匹配，未进行关联。')
      comic.source.rootPath = candidate.sourcePath
      comic.source.pagePaths = candidate.paths
      comic.sourceKey = makeSourceKey(candidate.sourcePath, candidate.size, candidate.modified, candidate.paths)
      comic.sourceId = makeSourceId(candidate.sourcePath)
      comic.contentSignature = makeContentSignature(candidate.size, candidate.modified, candidate.paths)
      comic.source.signature = comic.sourceKey
      comic.source.status = 'available'
      await safePut(comic)
      return true
    }
    if (comic.source.type === 'native-file') {
      const paths = await pickNativeFiles()
      const expectedName = comic.source.path?.split(/[\\/]/).pop()?.toLocaleLowerCase()
      const path = paths.find((item) => item.split(/[\\/]/).pop()?.toLocaleLowerCase() === expectedName)
      if (!path) throw new Error('文件名与原书来源不匹配，未进行关联。')
      const info = await nativeFileInfo(path)
      if (comic.format === 'images') {
        const pages = await openNativeReaderSource(path)
        try {
          if (comic.totalPages && pages.length !== comic.totalPages) throw new Error('压缩包页数与原书不匹配，未进行关联。')
        } finally {
          await closeNativeReaderFiles(pages)
        }
      }
      comic.source.path = path
      comic.sourceKey = makeSourceKey(path, info.size, info.modified)
      comic.sourceId = makeSourceId(path)
      comic.contentSignature = makeContentSignature(info.size, info.modified, [path])
      comic.source.signature = comic.sourceKey
      comic.source.status = 'available'
      await safePut(comic)
      return true
    }
    throw new Error('旧版浏览器来源需要在打开书目时重新授权。')
  }

  // ---- FSA single directory (images) ----
  async function importFSADirectory(): Promise<ImportResult> {
    const result = emptyResult()
    // @ts-ignore
    const handle: FileSystemDirectoryHandle = await window.showDirectoryPicker()
    const handles: FileSystemFileHandle[] = []
    for await (const [, h] of (handle as any).entries()) {
      if (h.kind === 'file' && isImage(h.name)) handles.push(h)
    }
    handles.sort(byName)
    if (!handles.length) {
      result.failed.push({ name: handle.name, reason: '目录中没有找到受支持的图片', retryable: true })
      result.durability = 'failed'
      return result
    }
    const pageNames = handles.map((page) => page.name)
    const sourceKey = makeSourceKey(handle.name, 0, 0, pageNames)
    if (comics.value.some((comic) => comic.sourceKey === sourceKey)) {
      result.skipped.push({ name: handle.name, reason: '同一来源已在书库中' })
      result.durability = 'session'
      return result
    }
    // Only the cover is materialized during import. Every other page stays as a handle
    // until the reader's bounded window requests it.
    const cover = await makeCover(await handles[0].getFile())
    const source: ComicSource = {
      type: 'fsa-dir',
      dirHandle: handle,
      dirPath: handle.name,
      filePaths: pageNames,
      signature: sourceKey,
      status: 'available',
    }
    const comic = await addComic({ title: handle.name, format: 'images', cover, sourceKey, source, totalPages: handles.length, tags: ['images'] })
    result.added.push(comic)
    result.durability = 'session'
    return result
  }

  // ---- Recursive scan (Tauri / File System Access) - builds local library ----
  async function importScanDirectory(): Promise<number> {
    // @ts-ignore
    const root: FileSystemDirectoryHandle = await window.showDirectoryPicker()
    scanning.value = true
    try {
      const books = new Map<string, { format: ComicFormat; title: string; handles: FileSystemFileHandle[] }>()
      const walk = async function* (dir: any, prefix: string): AsyncGenerator<{ name: string; path: string; handle: FileSystemFileHandle }> {
        for await (const [name, h] of dir.entries()) {
          const p = prefix ? prefix + '/' + name : name
          if (h.kind === 'directory') yield* walk(h, p)
          else if (h.kind === 'file') yield { name, path: p, handle: h }
        }
      }
      for await (const f of walk(root, root.name)) {
        const fmt = classify(f.name)
        if (!fmt || fmt === 'image') {
          if (fmt !== 'image') continue
          const parent = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : root.name
          const key = 'img:' + parent
          if (!books.has(key)) books.set(key, { format: 'images', title: parent.split('/').pop() || root.name, handles: [] })
          books.get(key)!.handles.push(f.handle)
        } else {
          const key = 'file:' + f.path
          if (!books.has(key)) books.set(key, { format: fmt as ComicFormat, title: f.name.replace(SINGLE_RE, ''), handles: [f.handle] })
        }
      }
      const existing = new Set(comics.value.map((c) => c.title + '|' + c.format))
      let added = 0
      for (const b of books.values()) {
        if (b.format === 'images') b.handles.sort(byName)
        const dk = b.title + '|' + b.format
        if (existing.has(dk)) continue
        const cover = b.handles.length ? await makeCover(await b.handles[0].getFile()) : undefined
        await addComic({
          title: b.title,
          format: b.format,
          cover,
          source: { type: 'fsa-file', fileHandles: b.handles },
          totalPages: b.format === 'images' ? b.handles.length : undefined,
          tags: [b.format],
        })
        existing.add(dk)
        added++
      }
      return added
    } finally {
      scanning.value = false
    }
  }

  // ---- Batch delete / clear shelf ----
  async function removeComics(ids: string[]) {
    for (const id of ids) await removeComic(id)
  }
  async function deleteSourceFiles(id: string) {
    const comic = comics.value.find((item) => item.id === id)
    if (!comic) return
    const source = comic.source
    if (source.type === 'native-file' && source.path) {
      await removeNativeFile(source.path)
    } else if (source.type === 'native-dir' && source.pagePaths?.length) {
      // Delete only the explicit page files belonging to this book; never recurse into the directory.
      for (const path of source.pagePaths) await removeNativeFile(path)
    } else {
      throw new Error('此来源不能由 Manga Reader 删除。')
    }
    await removeComic(id)
  }
  async function clearAll() {
    await clearAllTranslations()
    await clearNativeReaderCache().catch(() => undefined)
    await db.comics.clear()
    await db.bookmarks.clear()
    try { await db.blobs.clear() } catch { /* ignore */ }
    await clearBrowserPages().catch(() => undefined)
    try { await db.covers.clear() } catch { /* ignore */ }
    try { await db.readingSessions.clear() } catch { /* ignore */ }
    for (const cover of coverUrls.values()) URL.revokeObjectURL(cover.url)
    coverUrls.clear()
    session.clear()
    restorableIds.clear()
    comics.value = []
    bookmarks.value = []
  }

  async function exportMetadata() {
    const exportedComics = await Promise.all(comics.value.map(async (comic) => ({
      ...toPersistable(comic),
      cover: await coverDataUrl(comic),
    })))
    return {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      app: 'Manga Reader',
      comics: exportedComics,
      bookmarks: bookmarks.value.map((bookmark) => ({ ...bookmark })),
    }
  }

  async function restoreMetadata(input: unknown): Promise<{ comics: number; bookmarks: number }> {
    const data = input as { schemaVersion?: number; comics?: Comic[]; bookmarks?: Bookmark[] }
    if (![1, 2].includes(data?.schemaVersion || 0) || !Array.isArray(data.comics) || !Array.isArray(data.bookmarks)) {
      throw new Error('备份文件格式无效或版本不受支持。')
    }
    const restoredComics = data.comics.map((comic) => {
      // 备份文件可能来自旧版本或手工编辑, 缺 source 字段时不能直接读 comic.source.type(会抛错)
      const source = (comic.source && typeof comic.source === 'object' ? comic.source : { type: 'web-cache' as const, files: [] }) as Comic['source']
      return {
        ...comic,
        tags: Array.isArray(comic.tags) ? comic.tags : [],
        fit: comic.fit || 'width',
        sourceKey: comic.sourceKey || makeSourceKey(`${comic.title}|${comic.format}|${comic.id}`),
        source: {
          ...source,
          status: source.type === 'native-dir' || source.type === 'native-file' ? source.status : 'migration-required' as const,
        },
      }
    })
    await db.transaction('rw', db.comics, db.bookmarks, db.covers, async () => {
      for (const comic of restoredComics) await safePut(comic)
      await db.bookmarks.bulkPut(data.bookmarks!)
    })
    await load()
    return { comics: restoredComics.length, bookmarks: data.bookmarks.length }
  }

  return {
    comics, bookmarks, query, activeTag, shelfFilter, sortMode, filtered, allTags, recent, scanning,
    load, addComic, updateComic, updateComics, resetProgress, toggleFavorite, markSourcesChanged, beginReadingSession, finishReadingSession, removeComic, removeComics, deleteSourceFiles, clearAll, touch, addTag, setPageMode, setPageDir, setFitMode, setReadMode, setSpreadOffset, setAutoSpread, setRotation, setAutoCrop, addBookmark, updateBookmark, removeBookmark, bookmarksFor, readingStats,
    importInputFiles, batchImportFromInput, importArchive, relinkBrowserFiles, importNativeFiles, importNativePaths, importNativeDirectory, importNativeRoot, previewNativeRescan, applyNativeRescan, relinkSource, importFSADirectory, importScanDirectory, resolveFiles,
    exportMetadata, restoreMetadata, acquireCoverUrl, releaseCoverUrl, coverDataUrl,
  }
})
