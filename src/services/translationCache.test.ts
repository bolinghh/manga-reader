import Dexie from 'dexie'
import { getTypesettingEdits, saveTypesettingEdit, resetTypesettingEdit, pageFingerprint } from './translationCache'
import { beforeEach, describe, expect, it } from 'vitest'
import { translationDB, clearAllTranslations, clearBookTranslations, exportBookTranslations, getTranslationCacheLimits, isBookTranslationRetained, saveRecognitionCache, saveTranslationCache, setBookTranslationRetention, setTranslationCacheLimits } from './translationCache'
import type { TranslationRecord } from '../types/translation'
const record = (comicId: string, index: number): TranslationRecord => ({ key: `${comicId}:${index}`, comicId, pageIndex: index, blocks: [], complete: true, updatedAt: index })
beforeEach(async () => { await clearAllTranslations(); await translationDB.preferences.clear() })
describe('translation retention and export', () => {
  it('preserves early pages and original corrections in a retained long book', async () => {
    await setBookTranslationRetention('long', true)
    const records = Array.from({ length: 1001 }, (_, i) => record('long', i))
    await translationDB.pages.bulkPut(records); await translationDB.recognitions.bulkPut(records)
    await saveTranslationCache(record('long', 1001)); await saveRecognitionCache(record('long', 1001))
    expect(await translationDB.pages.count()).toBe(1002)
    expect(await translationDB.recognitions.count()).toBe(1002)
    expect(await translationDB.pages.get('long:0')).toBeDefined()
    expect(await translationDB.recognitions.get('long:0')).toBeDefined()
  })
  it('prunes only ordinary books and applies changed limits to existing results', async () => {
    await setBookTranslationRetention('protected', true)
    await translationDB.pages.bulkPut([...Array.from({ length: 600 }, (_, i) => record('protected', i)), ...Array.from({ length: 501 }, (_, i) => record('ordinary', i))])
    await saveTranslationCache(record('ordinary', 501))
    expect(await translationDB.pages.where('comicId').equals('protected').count()).toBe(600)
    expect(await translationDB.pages.where('comicId').equals('ordinary').count()).toBe(500)
    await setTranslationCacheLimits({ translations: 100, recognitions: 200 })
    expect(await getTranslationCacheLimits()).toEqual({ translations: 100, recognitions: 200 })
    expect(await translationDB.pages.where('comicId').equals('ordinary').count()).toBe(100)
    expect(await translationDB.pages.get('protected:0')).toBeDefined()
  })
  it('returns an unpinned book to the capacity limit', async () => {
    await setBookTranslationRetention('long', true)
    await translationDB.pages.bulkPut(Array.from({ length: 600 }, (_, i) => record('long', i)))
    await setBookTranslationRetention('long', false)
    expect(await isBookTranslationRetained('long')).toBe(false)
    expect(await translationDB.pages.count()).toBe(500)
    expect(await translationDB.pages.get('long:0')).toBeUndefined()
  })
  it('exports only the selected book in page order with original corrections', async () => {
    await saveTranslationCache(record('a', 2)); await saveTranslationCache(record('a', 0)); await saveTranslationCache(record('b', 1))
    const original = { ...record('a', 0), blocks: [{ id: 'x', source: 'corrected original', translation: '', uncertain: false, rect: { x: 0, y: 0, width: 1, height: 1 } }] }
    await saveRecognitionCache(original)
    const result = await exportBookTranslations('a', 'Export book')
    expect(result.pages.map(page => page.pageIndex)).toEqual([0, 2])
    expect(result.recognitions[0].blocks[0].source).toBe('corrected original')
    expect(result.title).toBe('Export book')
    expect(JSON.stringify(result)).not.toContain('apiKey')
  })
  it('removes retention with the book, while clearing page results alone preserves the choice', async () => {
    await setBookTranslationRetention('a', true); await clearBookTranslations('a')
    expect(await isBookTranslationRetained('a')).toBe(true)
    await clearBookTranslations('a', true)
    expect(await isBookTranslationRetained('a')).toBe(false)
    await expect(setTranslationCacheLimits({ translations: NaN, recognitions: 10 })).rejects.toThrow('缓存容量')
  })
})


describe('typesetting persistence and upgrade', () => {
  const edit = { key:'edit-a', comicId:'a', recordKey:'a:0', pageIndex:0, blockId:'bubble', source:'原文', translation:'校正版', skip:true }
  it('keeps edits separate from translations and deletes them with pruned or cleared pages', async () => {
    await saveTranslationCache(record('a',0)); await saveTypesettingEdit(edit)
    expect((await getTypesettingEdits('a:0'))[0].translation).toBe('校正版')
    expect((await exportBookTranslations('a','A')).typesetting).toHaveLength(1)
    await resetTypesettingEdit(edit.key); expect(await getTypesettingEdits('a:0')).toEqual([])
    await saveTypesettingEdit(edit)
    await translationDB.pages.bulkPut(Array.from({length:501},(_,i)=>record('a',i)))
    await setTranslationCacheLimits({translations:100,recognitions:100})
    expect(await getTypesettingEdits('a:0')).toEqual([])
    await saveTypesettingEdit({...edit,key:'latest',recordKey:'a:500',pageIndex:500})
    await clearBookTranslations('a'); expect(await translationDB.typesetting.count()).toBe(0)
  })
  it('upgrades the previous database without losing translations, recognition or retention', async () => {
    await translationDB.delete()
    const old = new Dexie('mangareader-translations')
    old.version(3).stores({pages:'key, comicId, updatedAt',languages:'comicId',recognitions:'key, comicId, updatedAt',retention:'comicId, keep',preferences:'id'})
    await old.open()
    await old.table('pages').put(record('legacy',0)); await old.table('recognitions').put(record('legacy',0))
    await old.table('retention').put({comicId:'legacy',keep:1})
    old.close(); await translationDB.open()
    expect(await translationDB.pages.get('legacy:0')).toBeDefined()
    expect(await translationDB.recognitions.get('legacy:0')).toBeDefined()
    expect(await isBookTranslationRetained('legacy')).toBe(true)
    expect(await translationDB.typesetting.count()).toBe(0)
  })
  it('changes the page version when the original image or crop setting changes', () => {
    const comic:any={id:'a',contentSignature:'version1',format:'images',source:{},autoCrop:false}
    const original=pageFingerprint(comic,0)
    expect(pageFingerprint({...comic,contentSignature:'version2'},0)).not.toBe(original)
    expect(pageFingerprint({...comic,autoCrop:true},0)).not.toBe(original)
  })
})
