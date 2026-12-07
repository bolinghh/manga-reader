import Dexie, { type Table } from 'dexie'
import type { TranslationConfig, TranslationRecord, RecognitionRecord, TypesettingEdit, GlossaryEntry, GlossaryRecord } from '../types/translation'
import type { Comic } from '../types'

interface BookLanguages { comicId: string; sourceLanguage: string; targetLanguage: string }
export interface TranslationCacheLimits { translations: number; recognitions: number }
interface Retention { comicId: string; keep: number }
interface CachePreferences extends TranslationCacheLimits { id: string }
export const DEFAULT_TRANSLATION_CACHE_LIMITS: TranslationCacheLimits = { translations: 500, recognitions: 1000 }
class TranslationDB extends Dexie {
  pages!: Table<TranslationRecord, string>
  languages!: Table<BookLanguages, string>
  recognitions!: Table<RecognitionRecord, string>
  retention!: Table<Retention, string>
  preferences!: Table<CachePreferences, string>
  typesetting!: Table<TypesettingEdit, string>
  glossaries!: Table<GlossaryRecord, string>
  constructor() {
    super('mangareader-translations')
    this.version(1).stores({ pages: 'key, comicId, updatedAt', languages: 'comicId' })
    this.version(2).stores({ recognitions: 'key, comicId, updatedAt' })
    this.version(3).stores({ retention: 'comicId, keep', preferences: 'id' })
    this.version(4).stores({ typesetting: 'key, comicId, recordKey' })
    this.version(5).stores({ glossaries: 'scopeKey' })
  }
}
export const translationDB = new TranslationDB()
export const translationCacheEvents = new EventTarget()
function plainClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(plainClone) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = plainClone(v)
  }
  return out as T
}

export function getTypesettingEdits(recordKey: string) { return translationDB.typesetting.where('recordKey').equals(recordKey).toArray() }
export function saveTypesettingEdit(edit: TypesettingEdit) { return translationDB.typesetting.put(plainClone(edit)) }
export function resetTypesettingEdit(key: string) { return translationDB.typesetting.delete(key) }

export function comicSeriesName(comic: Pick<Comic, 'title' | 'series'>): string {
  const raw = comic.series || comic.title.replace(/[\s\-_#·]*(?:第\s*|No\.?\s*|no\.?\s*)?\d+[\s]*[话卷期集回章节册]?$/i, '').trim()
  return raw || comic.title
}

export function glossaryScopeKeys(comic: Pick<Comic, 'id' | 'title' | 'series'>) {
  const series = comicSeriesName(comic).toLowerCase()
  return {
    global: 'global',
    series: `series:${series}`,
    book: `book:${comic.id}`,
    seriesLabel: comicSeriesName(comic),
  }
}

export function getGlossary(scopeKey: string) {
  return translationDB.glossaries.get(scopeKey)
}

export async function saveGlossary(record: GlossaryRecord) {
  const clean: GlossaryRecord = {
    scopeKey: record.scopeKey,
    label: record.label,
    entries: record.entries
      .map(item => ({ source: item.source.trim(), target: item.target.trim(), ...(item.note?.trim() ? { note: item.note.trim() } : {}) }))
      .filter(item => item.source && item.target),
    updatedAt: Date.now(),
  }
  await translationDB.glossaries.put(clean)
  translationCacheEvents.dispatchEvent(new Event('glossary'))
  return clean
}

export async function deleteGlossary(scopeKey: string) {
  await translationDB.glossaries.delete(scopeKey)
  translationCacheEvents.dispatchEvent(new Event('glossary'))
}

export async function getEffectiveGlossary(comic: Pick<Comic, 'id' | 'title' | 'series'>): Promise<GlossaryEntry[]> {
  const keys = glossaryScopeKeys(comic)
  const [globalRec, seriesRec, bookRec] = await Promise.all([
    translationDB.glossaries.get(keys.global),
    translationDB.glossaries.get(keys.series),
    translationDB.glossaries.get(keys.book),
  ])
  const merged = new Map<string, GlossaryEntry>()
  for (const record of [globalRec, seriesRec, bookRec]) {
    for (const entry of record?.entries || []) {
      const source = entry.source.trim()
      const target = entry.target.trim()
      if (source && target) merged.set(source, { source, target, ...(entry.note ? { note: entry.note } : {}) })
    }
  }
  return [...merged.values()]
}

export function glossaryFingerprint(entries: GlossaryEntry[]): string {
  if (!entries.length) return ''
  const input = entries
    .map(entry => `${entry.source}\0${entry.target}\0${entry.note || ''}`)
    .sort()
    .join('\n')
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `g_${(hash >>> 0).toString(36)}`
}

export function parseGlossaryText(text: string): GlossaryEntry[] {
  const out = new Map<string, GlossaryEntry>()
  for (const rawLine of text.replace(/\r/g, '').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('//')) continue
    let parts: string[] = []
    if (line.includes('\t')) parts = line.split('\t')
    else if (line.includes('->')) parts = line.split('->')
    else if (line.includes('=>')) parts = line.split('=>')
    else if (line.includes('=')) parts = line.split('=')
    if (parts.length < 2) continue
    const source = parts[0]!.trim()
    const target = parts[1]!.trim()
    const note = parts.slice(2).join(' ').trim()
    if (source && target) out.set(source, { source, target, ...(note ? { note } : {}) })
  }
  return [...out.values()]
}
export async function getTranslationCacheLimits(): Promise<TranslationCacheLimits> {
  const value = await translationDB.preferences.get('limits')
  return value ? { translations: value.translations, recognitions: value.recognitions } : { ...DEFAULT_TRANSLATION_CACHE_LIMITS }
}
export async function isBookTranslationRetained(comicId: string) {
  return (await translationDB.retention.get(comicId))?.keep === 1
}
async function prune<T extends TranslationRecord | RecognitionRecord>(table: Table<T, string>, limit: number) {
  const retained = await translationDB.retention.where('keep').equals(1).primaryKeys()
  const protectedCount = retained.length ? await table.where('comicId').anyOf(retained).count() : 0
  const extra = await table.count() - protectedCount - limit
  if (extra <= 0) return
  const books = new Set(retained)
  const keys = await table.orderBy('updatedAt').filter(record => !books.has(record.comicId)).limit(extra).primaryKeys()
  await table.bulkDelete(keys)
  if (table.name === 'pages') await translationDB.typesetting.where('recordKey').anyOf(keys).delete()
}
export async function setTranslationCacheLimits(value: TranslationCacheLimits) {
  if (![value.translations, value.recognitions].every(limit => Number.isInteger(limit) && limit >= 100 && limit <= 100000)) throw new Error('缓存容量需为 100–100,000 之间的整数。')
  knownSafePages = false
  knownSafeRecognitions = false
  await translationDB.transaction('rw', translationDB.preferences, translationDB.retention, translationDB.pages, translationDB.recognitions, translationDB.typesetting, async () => {
    await translationDB.preferences.put({ id: 'limits', ...value })
    await prune(translationDB.pages, value.translations)
    await prune(translationDB.recognitions, value.recognitions)
  })
  translationCacheEvents.dispatchEvent(new Event('retention'))
}
export async function setBookTranslationRetention(comicId: string, keep: boolean) {
  knownSafePages = false
  knownSafeRecognitions = false
  await translationDB.transaction('rw', translationDB.preferences, translationDB.retention, translationDB.pages, translationDB.recognitions, translationDB.typesetting, async () => {
    if (keep) await translationDB.retention.put({ comicId, keep: 1 })
    else await translationDB.retention.delete(comicId)
    if (!keep) {
      const limits = await getTranslationCacheLimits()
      await prune(translationDB.pages, limits.translations)
      await prune(translationDB.recognitions, limits.recognitions)
    }
  })
  translationCacheEvents.dispatchEvent(new Event('retention'))
}
export async function exportBookTranslations(comicId: string, title: string) {
  return translationDB.transaction('r', translationDB.pages, translationDB.recognitions, translationDB.typesetting, async () => {
    const [pages, recognitions, typesetting] = await Promise.all([
      translationDB.pages.where('comicId').equals(comicId).toArray(),
      translationDB.recognitions.where('comicId').equals(comicId).toArray(),
      translationDB.typesetting.where('comicId').equals(comicId).toArray(),
    ])
    const order = (a: { pageIndex: number; updatedAt: number }, b: { pageIndex: number; updatedAt: number }) => a.pageIndex - b.pageIndex || a.updatedAt - b.updatedAt
    return { schemaVersion: 1, app: 'Manga Reader', exportedAt: new Date().toISOString(), comicId, title, pages: pages.sort(order), recognitions: recognitions.sort(order), typesetting }
  })
}

function remapCacheKey(rawKey: string, comic: Comic, pageIndex: number, isRecognition: boolean): string {
  try {
    const parsed = JSON.parse(rawKey)
    if (!Array.isArray(parsed) || parsed.length < 4) return rawKey
    if (isRecognition && parsed[0] === 'ocr-v5') {
      parsed[1] = comic.id
      parsed[2] = pageIndex
      parsed[3] = pageFingerprint(comic, pageIndex)
      return JSON.stringify(parsed)
    }
    if (!isRecognition && parsed[0] === 'v3-local-rapidocr-paragraphs') {
      parsed[1] = comic.id
      parsed[2] = pageIndex
      parsed[3] = 'source:' + pageFingerprint(comic, pageIndex)
      return JSON.stringify(parsed)
    }
  } catch {
    /* keep original key when custom */
  }
  return rawKey
}

export async function importBookTranslations(
  comic: Comic,
  input: unknown,
  mode: 'merge' | 'replace' = 'merge',
): Promise<{ pages: number; recognitions: number; typesetting: number }> {
  const data = input as {
    schemaVersion?: unknown
    app?: unknown
    pages?: unknown
    recognitions?: unknown
    typesetting?: unknown
  }
  if (!data || data.schemaVersion !== 1 || (data.app !== 'Manga Reader' && data.app !== 'MangaReader')) {
    throw new Error('译文备份格式无效或版本不受支持。')
  }
  const rawPages = Array.isArray(data.pages) ? data.pages : []
  const rawRecognitions = Array.isArray(data.recognitions) ? data.recognitions : []
  const rawTypesetting = Array.isArray(data.typesetting) ? data.typesetting : []
  if (rawPages.length + rawRecognitions.length + rawTypesetting.length > 20_000) {
    throw new Error('导入的译文记录过多，请拆分后导入。')
  }
  if (!rawPages.length && !rawRecognitions.length && !rawTypesetting.length) {
    throw new Error('文件中没有可导入的译文或识别记录。')
  }

  const pageKeyMap = new Map<string, string>()
  const recognitionKeyMap = new Map<string, string>()

  const recognitions: RecognitionRecord[] = []
  for (const item of rawRecognitions) {
    if (!item || typeof item !== 'object') continue
    const rec = item as RecognitionRecord
    if (typeof rec.key !== 'string' || !Number.isInteger(rec.pageIndex) || rec.pageIndex < 0 || !Array.isArray(rec.blocks)) continue
    const nextKey = remapCacheKey(rec.key, comic, rec.pageIndex, true)
    recognitionKeyMap.set(rec.key, nextKey)
    recognitions.push(JSON.parse(JSON.stringify({ ...rec, key: nextKey, comicId: comic.id })))
  }

  const pages: TranslationRecord[] = []
  for (const item of rawPages) {
    if (!item || typeof item !== 'object') continue
    const rec = item as TranslationRecord
    if (typeof rec.key !== 'string' || !Number.isInteger(rec.pageIndex) || rec.pageIndex < 0 || !Array.isArray(rec.blocks)) continue
    const nextKey = remapCacheKey(rec.key, comic, rec.pageIndex, false)
    pageKeyMap.set(rec.key, nextKey)
    const nextRecKey = rec.recognitionKey
      ? (recognitionKeyMap.get(rec.recognitionKey) || remapCacheKey(rec.recognitionKey, comic, rec.pageIndex, true))
      : undefined
    pages.push(JSON.parse(JSON.stringify({ ...rec, key: nextKey, comicId: comic.id, ...(nextRecKey ? { recognitionKey: nextRecKey } : {}) })))
  }

  const typesetting: TypesettingEdit[] = []
  for (const item of rawTypesetting) {
    if (!item || typeof item !== 'object') continue
    const edit = item as TypesettingEdit
    if (typeof edit.recordKey !== 'string' || typeof edit.blockId !== 'string' || !Number.isInteger(edit.pageIndex)) continue
    const nextRecordKey = pageKeyMap.get(edit.recordKey) || remapCacheKey(edit.recordKey, comic, edit.pageIndex, false)
    const nextKey = JSON.stringify([nextRecordKey, edit.blockId])
    typesetting.push(JSON.parse(JSON.stringify({ ...edit, key: nextKey, comicId: comic.id, recordKey: nextRecordKey })))
  }

  await translationDB.transaction(
    'rw',
    translationDB.pages,
    translationDB.recognitions,
    translationDB.typesetting,
    translationDB.retention,
    async () => {
      if (mode === 'replace') {
        await translationDB.pages.where('comicId').equals(comic.id).delete()
        await translationDB.recognitions.where('comicId').equals(comic.id).delete()
        await translationDB.typesetting.where('comicId').equals(comic.id).delete()
      }
      if (recognitions.length) await translationDB.recognitions.bulkPut(recognitions)
      if (pages.length) await translationDB.pages.bulkPut(pages)
      if (typesetting.length) await translationDB.typesetting.bulkPut(typesetting)
      await translationDB.retention.put({ comicId: comic.id, keep: 1 })
    },
  )
  translationCacheEvents.dispatchEvent(new Event('retention'))
  return { pages: pages.length, recognitions: recognitions.length, typesetting: typesetting.length }
}
export function pageFingerprint(comic: Comic, pageIndex: number) {
  return JSON.stringify(['page-v1', comic.contentSignature || comic.source.signature || comic.sourceKey || comic.id, comic.format, pageIndex, !!comic.autoCrop])
}
export function recognitionCacheKey(comic: Comic, pageIndex: number, config: TranslationConfig) {
  return JSON.stringify([
    'ocr-v5', comic.id, pageIndex, pageFingerprint(comic, pageIndex),
    config.ocrEndpoint.trim().replace(/\/+$/, ''),
    config.sourceLanguage === 'auto' ? 'ja' : config.sourceLanguage,
    config.readingDirection,
    ...(config.ocrDetector && config.ocrDetector !== 'auto' ? [config.ocrDetector] : []),
    ...(config.ocrInpainter && config.ocrInpainter !== 'auto' ? [config.ocrInpainter] : []),
  ])
}
let pagesWritesSinceCheck = 0
let recognitionsWritesSinceCheck = 0
let knownSafePages = false
let knownSafeRecognitions = false

export function getRecognitionCache(key: string) { return translationDB.recognitions.get(key) }
export async function saveRecognitionCache(record: RecognitionRecord) {
  const plain = plainClone(record)
  const limits = await getTranslationCacheLimits()
  if (!knownSafeRecognitions || ++recognitionsWritesSinceCheck >= 8) {
    recognitionsWritesSinceCheck = 0
    await translationDB.transaction('rw', translationDB.recognitions, translationDB.retention, translationDB.preferences, async () => {
      await translationDB.recognitions.put(plain)
      const before = await translationDB.recognitions.count()
      if (before > limits.recognitions) {
        await prune(translationDB.recognitions, limits.recognitions)
        knownSafeRecognitions = false
      } else {
        knownSafeRecognitions = (limits.recognitions - before) >= 8
      }
    })
  } else {
    await translationDB.recognitions.put(plain)
  }
}

export function translationCacheKey(comicId: string, pageIndex: number, imageHash: string, config: TranslationConfig, glossaryHash = '') {
  // Credentials never enter cache keys, persisted records, or metadata backups.
  const ocrOptions = [
    ...(config.ocrDetector && config.ocrDetector !== 'auto' ? [`det:${config.ocrDetector}`] : []),
    ...(config.ocrInpainter && config.ocrInpainter !== 'auto' ? [`inp:${config.ocrInpainter}`] : []),
  ]
  return JSON.stringify(['v3-local-rapidocr-paragraphs', comicId, pageIndex, imageHash, config.provider, config.ocrEndpoint.trim().replace(/\/+$/, ''), config.endpoint.trim().replace(/\/+$/, ''), config.model.trim(), config.region || '', config.sourceLanguage, config.targetLanguage, config.readingDirection, ...ocrOptions, ...(glossaryHash ? [glossaryHash] : [])])
}
export function getTranslationCache(key: string) { return translationDB.pages.get(key) }
export async function saveTranslationCache(record: TranslationRecord) {
  const plain = plainClone(record)
  const limits = await getTranslationCacheLimits()
  if (!knownSafePages || ++pagesWritesSinceCheck >= 8) {
    pagesWritesSinceCheck = 0
    await translationDB.transaction('rw', translationDB.pages, translationDB.retention, translationDB.preferences, translationDB.typesetting, async () => {
      await translationDB.pages.put(plain)
      const before = await translationDB.pages.count()
      if (before > limits.translations) {
        await prune(translationDB.pages, limits.translations)
        knownSafePages = false
      } else {
        knownSafePages = (limits.translations - before) >= 8
      }
    })
  } else {
    await translationDB.pages.put(plain)
  }
}
export function getBookLanguages(comicId: string) { return translationDB.languages.get(comicId) }
export function saveBookLanguages(value: BookLanguages) { return translationDB.languages.put(value) }
export async function clearBookTranslations(comicId: string, includeLanguages = false) {
  translationCacheEvents.dispatchEvent(new CustomEvent('clear', { detail: comicId }))
  await translationDB.transaction('rw', translationDB.pages, translationDB.recognitions, translationDB.typesetting, translationDB.languages, translationDB.retention, async () => {
    await translationDB.pages.where('comicId').equals(comicId).delete()
    await translationDB.recognitions.where('comicId').equals(comicId).delete()
    await translationDB.typesetting.where('comicId').equals(comicId).delete()
    if (includeLanguages) {
      await translationDB.languages.delete(comicId)
      await translationDB.retention.delete(comicId)
    }
  })
  if (includeLanguages) translationCacheEvents.dispatchEvent(new Event('retention'))
}
export async function clearAllTranslations() {
  knownSafePages = false
  knownSafeRecognitions = false
  translationCacheEvents.dispatchEvent(new CustomEvent('clear', { detail: null }))
  await translationDB.transaction('rw', translationDB.pages, translationDB.languages, translationDB.recognitions, translationDB.retention, translationDB.typesetting, async () => {
    await translationDB.pages.clear()
    await translationDB.languages.clear()
    await translationDB.recognitions.clear()
    await translationDB.retention.clear()
    await translationDB.typesetting.clear()
  })
  translationCacheEvents.dispatchEvent(new Event('retention'))
}
