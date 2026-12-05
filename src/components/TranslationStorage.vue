<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Comic } from '../types'
import {
  DEFAULT_TRANSLATION_CACHE_LIMITS,
  exportBookTranslations,
  getTranslationCacheLimits,
  importBookTranslations,
  isBookTranslationRetained,
  setBookTranslationRetention,
  setTranslationCacheLimits,
  translationCacheEvents,
} from '../services/translationCache'
import { confirmDialog } from '../composables/useDialog'

const props = defineProps<{ books: Comic[]; lockedBookIds: string[]; initialBookId?: string }>()
const selected = ref(props.initialBookId || props.books[0]?.id || '')
const limits = ref({ ...DEFAULT_TRANSLATION_CACHE_LIMITS })
const retained = ref(false), busy = ref(false), message = ref(''), error = ref('')
const importInput = ref<HTMLInputElement>()
const book = computed(() => props.books.find(value => value.id === selected.value))
const locked = computed(() => props.lockedBookIds.includes(selected.value))
let generation = 0
async function refresh() {
  const current = ++generation
  try {
    const [saved, keep] = await Promise.all([getTranslationCacheLimits(), isBookTranslationRetained(selected.value)])
    if (current === generation) { limits.value = saved; retained.value = keep }
  } catch { if (current === generation) error.value = '无法读取保存设置，请重新打开翻译任务。' }
}
watch(selected, () => { message.value = ''; error.value = ''; void refresh() })
watch(() => props.books, () => { if (!book.value) selected.value = props.books[0]?.id || '' })
onMounted(() => { void refresh(); translationCacheEvents.addEventListener('retention', refresh) })
onBeforeUnmount(() => { generation++; translationCacheEvents.removeEventListener('retention', refresh) })
async function run(action: () => Promise<void>, success: string) {
  if (busy.value) return
  const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
  busy.value = true; message.value = ''; error.value = ''
  try { await action(); message.value = success }
  catch (cause) { error.value = cause instanceof Error ? cause.message : '操作失败，请检查本地存储空间后重试。' }
  finally {
    busy.value = false
    await nextTick()
    if (trigger?.isConnected && document.activeElement === document.body) trigger.focus()
  }
}
async function toggleRetention() {
  if (!book.value || locked.value) return
  const id = selected.value, keep = !retained.value
  await run(() => setBookTranslationRetention(id, keep), keep ? '已保留此书的全部译文与原文识别。' : '已取消保留，此书结果将按普通缓存容量清理。')
  await refresh()
}
async function download() {
  const current = book.value
  if (!current) return
  await run(async () => {
    const data = await exportBookTranslations(current.id, current.title)
    if (!data.pages.length && !data.recognitions.length) throw new Error('此书尚无可导出的译文或原文识别。')
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url; link.download = `${current.title.replace(/[\\/:*?"<>|]/g, '_') || '漫画'}-译文.json`
    document.body.appendChild(link)
    try { link.click() } finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000) }
  }, '已导出此书的译文与原文识别。')
}
async function onImportFile(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0]
  ;(event.target as HTMLInputElement).value = ''
  const current = book.value
  if (!file || !current) return
  let parsed: unknown
  try {
    parsed = JSON.parse(await file.text())
  } catch {
    error.value = '译文文件不是有效的 JSON 格式。'
    return
  }
  const replace = await confirmDialog({
    title: '导入译文方式',
    message: `准备将译文导入到《${current.title}》。是否先清空此书现有译文再导入？（选“取消”将改为按页合并，选“确认”则覆盖现有译文）`,
    confirmText: '覆盖导入',
    cancelText: '合并导入',
  })
  let summary = ''
  await run(async () => {
    const res = await importBookTranslations(current, parsed, replace ? 'replace' : 'merge')
    summary = `已导入 ${res.pages} 页译文、${res.recognitions} 页识别与 ${res.typesetting} 条嵌字调整，并已设为保留。`
  }, '')
  if (summary && !error.value) message.value = summary
  await refresh()
}
</script>

<template>
  <details class="mt-4 border-b border-[color:var(--line)] pb-4">
    <summary class="cursor-pointer py-2 font-semibold">译文保存与导入导出</summary>
    <p class="translation-muted mt-2">批量翻译或导入译文会自动保留此书的全部结果。保留的书不受普通缓存容量限制，直到取消保留、清除缓存或移出书架。</p>
    <label class="mt-4 block text-sm">选择漫画
      <select v-model="selected" class="translation-input mt-2" :disabled="busy || !books.length">
        <option v-if="!books.length" value="">书库中还没有漫画</option>
        <option v-for="item in books" :key="item.id" :value="item.id">{{ item.title }}</option>
      </select>
    </label>
    <div class="translation-row mt-3 flex-wrap">
      <button type="button" class="comic-btn" :aria-pressed="retained" :disabled="busy || !book || locked" @click="toggleRetention">{{ retained ? '取消保留此书' : '保留此书全部译文' }}</button>
      <button type="button" class="comic-btn" :disabled="busy || !book" @click="download">导出此书译文</button>
      <button type="button" class="comic-btn" :disabled="busy || !book" @click="importInput?.click()">导入译文 JSON</button>
      <input ref="importInput" type="file" accept=".json,application/json" hidden @change="onImportFile" />
    </div>
    <p v-if="locked" class="translation-muted mt-2">此书的翻译任务尚未结束，结果会持续保留。</p>
    <form class="mt-4" @submit.prevent="run(() => setTranslationCacheLimits(limits), '普通缓存容量已保存。')">
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label class="text-sm">普通译文容量（份）<input v-model.number="limits.translations" class="translation-input mt-2" type="number" min="100" max="100000" step="100" required :disabled="busy" /></label>
        <label class="text-sm">普通原文识别容量（份）<input v-model.number="limits.recognitions" class="translation-input mt-2" type="number" min="100" max="100000" step="100" required :disabled="busy" /></label>
      </div>
      <p class="translation-muted mt-2">减少容量会清理未保留书目的较早结果；以后重读可能重新消耗翻译额度。</p>
      <button class="comic-btn mt-3" type="submit" :disabled="busy">{{ busy ? '处理中…' : '保存容量' }}</button>
    </form>
    <p v-if="message" class="translation-muted mt-3" role="status">{{ message }}</p>
    <p v-if="error" class="translation-error mt-3" role="alert">{{ error }}</p>
  </details>
</template>
