import { computed, nextTick, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { Comic, ReaderController } from '../types'
import type { TranslationActivation, TranslationConfig, TranslationLayerState, TranslationRecord, TranslationRect, TranslationSelection, TypesettingEdit } from '../types/translation'
import { useTranslationSettings } from '../stores/translation'
import { useTranslationJobs } from '../stores/translationJobs'
import {
  clearBookTranslations, getBookLanguages, getEffectiveGlossary, getRecognitionCache, getTranslationCache,
  getTypesettingEdits, glossaryFingerprint, resetTypesettingEdit, saveBookLanguages, saveRecognitionCache,
  saveTranslationCache, saveTypesettingEdit, recognitionCacheKey, translationCacheEvents,
} from '../services/translationCache'
import { recognizeTranslation, translateBlocks } from '../services/translation'
import { mergeTypesettingGeometry } from '../services/typesettingGeometry'
import { pageTranslationKey, translatePageTask } from '../services/translationTask'
import { validateTranslationConfig } from '../services/translationProviders'
import { throwIfAborted } from '../utils/translationImage'

export function useTranslation(comic: () => Comic, reader: Ref<ReaderController | null>, position: Ref<number>, ready: Ref<boolean>, direction: () => 'ltr' | 'rtl') {
  const settings = useTranslationSettings()
  const jobs = useTranslationJobs()
  const enabled = ref(false), sidebarOpen = ref(false), selecting = ref(false), configOpen = ref(false), glossaryOpen = ref(false)
  const sourceLanguage = ref('ja'), targetLanguage = ref('zh-Hans')
  const records = ref<Record<number, TranslationRecord>>({})
  const displayMode = ref<'point' | 'typeset'>('point')
  const peekingOriginal = ref(false)
  const editingTypeset = ref(false)
  const glossaryCount = ref(0)
  const glossaryHash = ref('')
  const edits = ref<Record<number, Record<string, TypesettingEdit>>>({})
  const active = ref<TranslationActivation | null>(null)
  const busy = ref(false), phase = ref(''), error = ref(''), notice = ref('')
  const busyPage = ref<number | null>(null)
  const prefetching = ref(false), prefetchPage = ref<number | null>(null)
  const currentPage = computed(() => Math.max(0, Math.floor(position.value) - 1))
  const config = computed<TranslationConfig>(() => ({ provider: settings.provider, ocrEndpoint: settings.ocrEndpoint, ocrDetector: settings.ocrDetector, ocrInpainter: settings.ocrInpainter, ocrExecutionProvider: settings.ocrExecutionProvider, endpoint: settings.provider === 'indextranslate' ? settings.indexEndpoint : settings.endpoint, model: settings.provider === 'indextranslate' ? settings.indexModel : settings.model, apiKey: settings.provider === 'indextranslate' ? settings.indexApiKey : settings.apiKey, jsonMode: settings.jsonMode, secretId: settings.secretId, region: settings.region, email: settings.email, sourceLanguage: sourceLanguage.value, targetLanguage: targetLanguage.value, readingDirection: direction() }))
  const layerPages = computed(() => Object.fromEntries(Object.entries(records.value).map(([key, record]) => [key, record.blocks])))
  const layer = computed<TranslationLayerState>(() => ({ enabled: enabled.value, selecting: selecting.value, displayMode: displayMode.value, peekingOriginal: peekingOriginal.value, editingTypeset: editingTypeset.value, defaultFontFamily: settings.defaultTypesetFont, edits: edits.value, targetLanguage: targetLanguage.value, pages: layerPages.value, activeId: active.value ? `${active.value.pageIndex}:${active.value.block.id}` : null }))
  const currentRecord = computed(() => records.value[currentPage.value])
  const visibleRecords = computed(() => (reader.value?.visiblePages() || [currentPage.value]).map((index) => records.value[index]).filter((record): record is TranslationRecord => !!record))
  let request: AbortController | null = null
  let cacheRead: AbortController | null = null
  let prefetchControl: AbortController | null = null
  let autoTimer: number | undefined
  let prefetchTimer: number | undefined
  const autoAttempted = new Set<string>()
  let disposed = false
  let languagesLoaded = false
  let pendingRetry: (() => Promise<void>) | null = null

  async function refreshGlossaryState() {
    const targetId = comic().id
    const entries = await getEffectiveGlossary(comic()).catch(() => [])
    if (disposed || comic().id !== targetId) return
    glossaryCount.value = entries.length
    glossaryHash.value = glossaryFingerprint(entries)
  }
  async function loadLanguages() {
    const targetId = comic().id
    languagesLoaded = false
    try {
      const saved = await getBookLanguages(targetId)
      if (disposed || comic().id !== targetId) return
      if (saved) { sourceLanguage.value = saved.sourceLanguage; targetLanguage.value = saved.targetLanguage }
    } catch {
      if (!disposed) notice.value = '无法读取语言设置，本次使用默认语言。'
    } finally {
      if (!disposed && comic().id === targetId) languagesLoaded = true
    }
  }
  void refreshGlossaryState()
  void loadLanguages()
  const onGlossaryChange = () => { void refreshGlossaryState().then(() => readVisibleCache()) }
  translationCacheEvents.addEventListener('glossary', onGlossaryChange)

  watch([sourceLanguage, targetLanguage], () => {
    if (languagesLoaded) void saveBookLanguages({ comicId: comic().id, sourceLanguage: sourceLanguage.value, targetLanguage: targetLanguage.value }).catch(() => { notice.value = '语言设置未能保存。' })
  })

  function clearTimersAndPrefetch() {
    window.clearTimeout(autoTimer); autoTimer = undefined
    window.clearTimeout(prefetchTimer); prefetchTimer = undefined
    prefetchControl?.abort(); prefetchControl = null
    prefetching.value = false; prefetchPage.value = null
  }
  function cancel() {
    clearTimersAndPrefetch()
    request?.abort(); request = null
    busy.value = false; phase.value = ''; busyPage.value = null
  }
  function setPeekingOriginal(value: boolean) {
    peekingOriginal.value = value
  }
  function toggleEditingTypeset() {
    editingTypeset.value = !editingTypeset.value
    if (editingTypeset.value) { selecting.value = false; active.value = null }
  }
  function toggle() {
    enabled.value = !enabled.value
    sidebarOpen.value = enabled.value
    if (!enabled.value) { selecting.value = false; active.value = null; peekingOriginal.value = false; editingTypeset.value = false; cancel() }
  }
  function select(activation: TranslationActivation) { active.value = activation }
  function closeCard() { active.value = null }
  function startSelection() {
    if (!settings.ready) { configOpen.value = true; return }
    selecting.value = !selecting.value
    enabled.value = true
    active.value = null
    editingTypeset.value = false
    if (selecting.value) sidebarOpen.value = false
  }
  function checkConfig() {
    if (!settings.ready) { configOpen.value = true; error.value = '请先配置翻译服务。'; return false }
    if (settings.provider === 'mymemory' && sourceLanguage.value === 'auto') { error.value = 'MyMemory 需要指定原文语言，请选择日语、英语等语言后重试。'; return false }
    try { validateTranslationConfig(config.value); return true } catch (cause) { error.value = (cause as Error).message; configOpen.value = true; return false }
  }
  async function cacheFor(pageIndex: number, signal: AbortSignal, snapshot: TranslationConfig) {
    if (!reader.value) throw new Error('页面尚未就绪，请稍后重试。')
    const key = pageTranslationKey(comic(), pageIndex, snapshot, glossaryHash.value)
    let cached: TranslationRecord | undefined
    try { cached = await getTranslationCache(key) } catch { notice.value = '本地缓存暂时不可用，翻译仍可使用。' }
    throwIfAborted(signal)
    return { key, cached }
  }
  async function persist(record: TranslationRecord, signal: AbortSignal) {
    throwIfAborted(signal)
    records.value = { ...records.value, [record.pageIndex]: record }
    try { await saveTranslationCache(record) } catch { notice.value = '译文已生成，但本地缓存写入失败；本次阅读仍可查看。' }
  }
  function canRunSilently() {
    if (!settings.ready || !reader.value) return false
    if (settings.provider === 'mymemory' && sourceLanguage.value === 'auto') return false
    try { validateTranslationConfig(config.value); return true } catch { return false }
  }
  function schedulePrefetch() {
    window.clearTimeout(prefetchTimer)
    if (!enabled.value || !ready.value || !settings.prefetchNext || busy.value || !canRunSilently()) return
    const visible = reader.value?.visiblePages() || [currentPage.value]
    const nextPage = Math.max(...visible) + 1
    const total = comic().totalPages
    if (total && nextPage >= total) return
    prefetchTimer = window.setTimeout(async () => {
      if (disposed || !enabled.value || !settings.prefetchNext || busy.value || !reader.value || !canRunSilently()) return
      const snapshot = { ...config.value }
      const key = pageTranslationKey(comic(), nextPage, snapshot, glossaryHash.value)
      const existing = await getTranslationCache(key).catch(() => undefined)
      if (existing?.complete || disposed || !enabled.value || busy.value) return
      prefetchControl?.abort()
      const control = new AbortController(); prefetchControl = control
      prefetching.value = true; prefetchPage.value = nextPage
      try {
        await translatePageTask(comic(), nextPage, snapshot, reader.value.capturePage.bind(reader.value), control.signal)
      } catch {
        // Silent prefetch never surfaces transient errors or disrupts current reading.
      } finally {
        if (prefetchControl === control) { prefetchControl = null; prefetching.value = false; prefetchPage.value = null }
      }
    }, 600)
  }
  async function readVisibleCache() {
    cacheRead?.abort()
    window.clearTimeout(autoTimer)
    if (!enabled.value || !ready.value || !settings.ready || busy.value) return
    const control = new AbortController(); cacheRead = control
    const snapshot = { ...config.value }
    const pages = reader.value?.visiblePages() || [currentPage.value]
    let missingPage: number | null = null
    try {
      for (const page of pages) {
        const { cached } = await cacheFor(page, control.signal, snapshot)
        if (cached) {
          records.value = { ...records.value, [page]: cached }
          const saved = await getTypesettingEdits(cached.key)
          throwIfAborted(control.signal)
          edits.value = { ...edits.value, [page]: Object.fromEntries(saved.filter(edit => cached.blocks.some(block => block.id === edit.blockId && block.source === edit.source)).map(edit => [edit.blockId, edit])) }
          if (!cached.complete && missingPage === null) missingPage = page
        }
        else {
          const next = { ...records.value }; delete next[page]; records.value = next
          if (missingPage === null) missingPage = page
        }
      }
      if (displayMode.value === 'typeset' && Object.values(records.value).some(record => record.blocks.some(block => !block.typesetting))) void prepareTypesetting()
      if (missingPage !== null && settings.autoTranslate && canRunSilently()) {
        const attemptKey = pageTranslationKey(comic(), missingPage, snapshot, glossaryHash.value)
        if (!autoAttempted.has(attemptKey)) {
          const target = missingPage
          autoTimer = window.setTimeout(() => {
            if (disposed || !enabled.value || !settings.autoTranslate || busy.value || !reader.value?.visiblePages().includes(target)) return
            autoAttempted.add(attemptKey)
            void runPage(target, false)
          }, 240)
        }
      } else if (missingPage === null && settings.prefetchNext) {
        schedulePrefetch()
      }
    } catch (cause) {
      if (!control.signal.aborted) notice.value = '此页缓存尚未就绪，可点击“翻译当前页”重新读取。'
    }
  }
  async function runPage(pageIndex: number, force = false, region?: TranslationRect) {
    if (!checkConfig()) return
    enabled.value = true; selecting.value = false; active.value = null
    cancel(); cacheRead?.abort()
    const control = new AbortController(); request = control
    const signal = control.signal, snapshot = { ...config.value }
    busy.value = true; busyPage.value = pageIndex; error.value = ''; notice.value = ''; phase.value = '读取页面…'
    pendingRetry = () => runPage(pageIndex, force, region)
    try {
      if (!reader.value) throw new Error('页面尚未就绪，请稍后重试。')
      const record = await translatePageTask(comic(), pageIndex, snapshot, reader.value.capturePage.bind(reader.value), signal, { force, region, phase: value => { if (request === control) phase.value = value }, notice: value => { if (request === control) notice.value = value } })
      throwIfAborted(signal)
      if (record) records.value = { ...records.value, [record.pageIndex]: record }
      if (currentPage.value === pageIndex) sidebarOpen.value = true
      if (settings.prefetchNext) schedulePrefetch()
    } catch (cause) {
      if (!signal.aborted) {
        error.value = cause instanceof Error ? cause.message : '翻译失败，请重试。'
        const partial = await getTranslationCache(pageTranslationKey(comic(), pageIndex, snapshot, glossaryHash.value)).catch(() => undefined)
        if (!signal.aborted && partial) records.value = { ...records.value, [pageIndex]: partial }
      }
    } finally {
      if (request === control) { request = null; busy.value = false; busyPage.value = null; phase.value = '' }
    }
  }
  async function translatePage(force = false) {
    autoAttempted.delete(pageTranslationKey(comic(), currentPage.value, config.value, glossaryHash.value))
    sidebarOpen.value = true; await runPage(currentPage.value, force)
  }
  async function translateRegion(selection: TranslationSelection) {
    selecting.value = false; sidebarOpen.value = true
    if (selection.pageIndex !== currentPage.value) {
      reader.value?.goTo(selection.pageIndex + 1)
      await nextTick()
    }
    await runPage(selection.pageIndex, false, selection.rect)
  }
  async function correctSource(pageIndex: number, id: string, source: string) {
    const record = records.value[pageIndex]
    if (!record || !source.trim() || source.length > 4000 || !checkConfig()) return
    const background = jobs.jobs.find(job => job.comicId === comic().id && ['queued', 'running'].includes(job.status))
    if (background) { await jobs.pause(background.id); notice.value = '已暂停此书后台任务，可在翻译任务中继续。' }
    if (disposed) return
    cancel(); cacheRead?.abort()
    const control = new AbortController(); request = control
    busy.value = true; busyPage.value = pageIndex; phase.value = '重新翻译…'; error.value = ''
    pendingRetry = () => correctSource(pageIndex, id, source)
    try {
      const blocks = record.blocks.map((block) => block.id === id ? { ...block, source: source.trim(), uncertain: false } : block)
      const recognitionKey = record.recognitionKey || recognitionCacheKey(comic(), pageIndex, config.value)
      const prior = await getRecognitionCache(recognitionKey).catch(() => undefined)
      throwIfAborted(control.signal)
      await saveRecognitionCache({ key: recognitionKey, comicId: comic().id, pageIndex, blocks: blocks.map(block => ({ ...block, translation: '' })), complete: prior?.complete ?? record.complete, updatedAt: Date.now() }).catch(() => { notice.value = '原文更正未能保存到本地。' })
      throwIfAborted(control.signal)
      const glossary = await getEffectiveGlossary(comic()).catch(() => [])
      throwIfAborted(control.signal)
      const translated = await translateBlocks(blocks, { ...config.value }, control.signal, id, undefined, glossary.length ? { glossary } : undefined)
      await persist({ ...record, blocks: translated, updatedAt: Date.now() }, control.signal)
      if (active.value?.block.id === id) active.value = { ...active.value, block: translated.find((block) => block.id === id)! }
    } catch (cause) { if (!control.signal.aborted) error.value = cause instanceof Error ? cause.message : '重新翻译失败。' }
    finally { if (request === control) { request = null; busy.value = false; busyPage.value = null; phase.value = '' } }
  }
  async function retry() { await pendingRetry?.() }
  async function prepareTypesetting(force = false) {
    if (busy.value || !reader.value) return
    cancel(); cacheRead?.abort()
    const control = new AbortController(); request = control
    busy.value = true; phase.value = '补充气泡边界（仅本地识别）…'; error.value = ''
    try {
      for (const page of reader.value.visiblePages()) {
        const record = records.value[page]
        if (!record || !force && record.blocks.every(block => block.typesetting)) continue
        busyPage.value = page
        const fresh = await recognizeTranslation(await reader.value.capturePage(page, control.signal), { ...config.value }, control.signal)
        const blocks = mergeTypesettingGeometry(force ? record.blocks.map(block => ({ ...block, typesetting: undefined })) : record.blocks, fresh)
        await persist({ ...record, blocks, updatedAt: Date.now() }, control.signal)
      }
      notice.value = '气泡边界已准备；不适合自动嵌字的区域会保留原文。未调用文字翻译服务。'
    } catch (cause) { if (!control.signal.aborted) error.value = cause instanceof Error ? cause.message : '边界准备失败，请重试或手动调整。' }
    finally { if (request === control) { request = null; busy.value = false; busyPage.value = null; phase.value = '' } }
  }
  async function setDisplayMode(mode: 'point' | 'typeset') {
    displayMode.value = mode
    if (mode !== 'typeset') editingTypeset.value = false
    if (mode === 'typeset') await prepareTypesetting()
  }
  async function updateTypesetting(page: number, blockId: string, value: Partial<TypesettingEdit> | null) {
    const record = records.value[page], block = record?.blocks.find(item => item.id === blockId)
    if (!record || !block) return
    const key = JSON.stringify([record.key, blockId])
    try {
      const next = { ...edits.value[page] }
      if (value === null) { await resetTypesettingEdit(key); delete next[blockId] }
      else {
        const edit: TypesettingEdit = { ...next[blockId], ...value, key, comicId: comic().id, recordKey: record.key, pageIndex: page, blockId, source: block.source }
        await saveTypesettingEdit(edit); next[blockId] = edit
      }
      edits.value = { ...edits.value, [page]: next }; notice.value = '嵌字调整已保存。'; error.value = ''
    } catch { error.value = '嵌字调整未能保存，请检查本地存储空间后重试。' }
  }
  async function clearCache() {
    cancel(); cacheRead?.abort(); active.value = null
    try { await clearBookTranslations(comic().id); records.value = {}; edits.value = {}; notice.value = '已清除此书的翻译缓存。'; error.value = '' }
    catch { error.value = '缓存清理失败，请重试。' }
  }
  function escape() {
    if (glossaryOpen.value) { glossaryOpen.value = false; return true }
    if (editingTypeset.value) { editingTypeset.value = false; return true }
    if (active.value) { closeCard(); return true }
    if (selecting.value) { selecting.value = false; sidebarOpen.value = true; return true }
    if (sidebarOpen.value) { sidebarOpen.value = false; return true }
    if (enabled.value) { toggle(); return true }
    return false
  }
  watch([() => comic().id, currentPage, () => JSON.stringify([settings.provider, settings.ocrEndpoint, settings.ocrDetector, settings.ocrInpainter, settings.ocrExecutionProvider, settings.endpoint, settings.model, settings.region, sourceLanguage.value, targetLanguage.value, direction(), comic().autoCrop, glossaryHash.value])], (now, old) => {
    cancel(); cacheRead?.abort(); active.value = null; selecting.value = false; error.value = ''; notice.value = ''; pendingRetry = null
    if (old && now[0] !== old[0]) {
      records.value = {}; edits.value = {}; autoAttempted.clear()
      void refreshGlossaryState()
      void loadLanguages()
    } else if (old && now[2] !== old[2]) {
      records.value = {}; edits.value = {}; autoAttempted.clear()
    } else {
      records.value = Object.fromEntries(Object.entries(records.value).filter(([index]) => Math.abs(Number(index) - currentPage.value) <= 3))
      edits.value = Object.fromEntries(Object.entries(edits.value).filter(([index]) => Math.abs(Number(index) - currentPage.value) <= 3))
    }
    void readVisibleCache()
  })
  watch(() => [settings.autoTranslate, settings.prefetchNext], () => {
    autoAttempted.clear()
    void readVisibleCache()
  })
  watch([enabled, ready, reader, () => JSON.stringify(reader.value?.visiblePages() || [])], () => { void readVisibleCache() }, { flush: 'post' })
  watch(() => jobs.revision, () => { void readVisibleCache() })
  onBeforeUnmount(() => { disposed = true; translationCacheEvents.removeEventListener('glossary', onGlossaryChange); cancel(); cacheRead?.abort() })
  return {
    settings, enabled, sidebarOpen, selecting, configOpen, glossaryOpen, glossaryCount, refreshGlossaryState,
    sourceLanguage, targetLanguage, records, layer, active, busy, phase, error, notice, busyPage, prefetching, prefetchPage,
    peekingOriginal, setPeekingOriginal, editingTypeset, toggleEditingTypeset, currentPage, currentRecord, visibleRecords,
    toggle, select, closeCard, startSelection, translatePage, translateRegion, correctSource, cancel, retry, clearCache, escape,
    config, displayMode, edits, setDisplayMode, prepareTypesetting, updateTypesetting,
  }
}
