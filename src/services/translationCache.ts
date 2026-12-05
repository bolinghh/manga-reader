import Dexie, { type Table } from 'dexie'
import type { TranslationConfig, TranslationRecord, RecognitionRecord, TypesettingEdit } from '../types/translation'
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
  constructor() {
    super('mangareader-translations')
    this.version(1).stores({ pages: 'key, comicId, updatedAt', languages: 'comicId' })
    this.version(2).stores({ recognitions: 'key, comicId, updatedAt' })
    this.version(3).stores({ retention: 'comicId, keep', preferences: 'id' })
    this.version(4).stores({ typesetting: 'key, comicId, recordKey' })
  }
}
export const translationDB = new TranslationDB()
export const translationCacheEvents = new EventTarget()
export function getTypesettingEdits(recordKey: string) { return translationDB.typesetting.where('recordKey').equals(recordKey).toArray() }
export function saveTypesettingEdit(edit: TypesettingEdit) { return translationDB.typesetting.put(JSON.parse(JSON.stringify(edit))) }
export function resetTypesettingEdit(key: string) { return translationDB.typesetting.delete(key) }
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
  await translationDB.transaction('rw', translationDB.preferences, translationDB.retention, translationDB.pages, translationDB.recognitions, translationDB.typesetting, async () => {
    await translationDB.preferences.put({ id: 'limits', ...value })
    await prune(translationDB.pages, value.translations)
    await prune(translationDB.recognitions, value.recognitions)
  })
  translationCacheEvents.dispatchEvent(new Event('retention'))
}
export async function setBookTranslationRetention(comicId: string, keep: boolean) {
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
    return { schemaVersion: 1, app: 'MangaReader', exportedAt: new Date().toISOString(), comicId, title, pages: pages.sort(order), recognitions: recognitions.sort(order), typesetting }
  })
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
export function getRecognitionCache(key: string) { return translationDB.recognitions.get(key) }
export async function saveRecognitionCache(record: RecognitionRecord) {
  await translationDB.transaction('rw', translationDB.recognitions, translationDB.retention, translationDB.preferences, async () => {
    await translationDB.recognitions.put(JSON.parse(JSON.stringify(record)))
    await prune(translationDB.recognitions, (await getTranslationCacheLimits()).recognitions)
  })
}

export function translationCacheKey(comicId: string, pageIndex: number, imageHash: string, config: TranslationConfig) {
  // Credentials never enter cache keys, persisted records, or metadata backups.
  return JSON.stringify(['v3-local-rapidocr-paragraphs', comicId, pageIndex, imageHash, config.provider, config.ocrEndpoint.trim().replace(/\/+$/, ''), config.endpoint.trim().replace(/\/+$/, ''), config.model.trim(), config.region || '', config.sourceLanguage, config.targetLanguage, config.readingDirection])
}
export function getTranslationCache(key: string) { return translationDB.pages.get(key) }
export async function saveTranslationCache(record: TranslationRecord) {
  const plain = JSON.parse(JSON.stringify(record)) as TranslationRecord
  await translationDB.transaction('rw', translationDB.pages, translationDB.retention, translationDB.preferences, translationDB.typesetting, async () => {
    await translationDB.pages.put(plain)
    await prune(translationDB.pages, (await getTranslationCacheLimits()).translations)
  })
}
export function getBookLanguages(comicId: string) { return translationDB.languages.get(comicId) }
export function saveBookLanguages(value: BookLanguages) { return translationDB.languages.put(value) }
export async function clearBookTranslations(comicId: string, includeLanguages = false) {
  translationCacheEvents.dispatchEvent(new CustomEvent('clear', { detail: comicId }))
  await translationDB.pages.where('comicId').equals(comicId).delete()
  await translationDB.recognitions.where('comicId').equals(comicId).delete()
  await translationDB.typesetting.where('comicId').equals(comicId).delete()
  if (includeLanguages) {
    await translationDB.languages.delete(comicId)
    await translationDB.retention.delete(comicId)
    translationCacheEvents.dispatchEvent(new Event('retention'))
  }
}
export async function clearAllTranslations() {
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
