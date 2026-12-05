<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Comic } from '../types'
import type { GlossaryEntry } from '../types/translation'
import { deleteGlossary, getEffectiveGlossary, getGlossary, glossaryScopeKeys, parseGlossaryText, saveGlossary } from '../services/translationCache'
import { useOverlayFocus } from '../composables/useOverlayFocus'
import Icon from './Icon.vue'

const props = defineProps<{ modelValue: boolean; comic: Comic }>()
const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void; (e: 'updated'): void }>()

const open = ref(props.modelValue)
const dialog = ref<HTMLElement>()
const overlay = useOverlayFocus(open, dialog)

type Scope = 'series' | 'book' | 'global'
const scope = ref<Scope>('series')
const entries = ref<GlossaryEntry[]>([])
const effectiveCount = ref(0)
const draftSource = ref('')
const draftTarget = ref('')
const draftNote = ref('')
const busy = ref(false)
const message = ref('')
const error = ref('')
const importInput = ref<HTMLInputElement>()

const scopes = computed(() => glossaryScopeKeys(props.comic))
const activeScopeKey = computed(() => scope.value === 'series' ? scopes.value.series : scope.value === 'book' ? scopes.value.book : scopes.value.global)
const activeScopeLabel = computed(() => scope.value === 'series' ? `系列：${scopes.value.seriesLabel}` : scope.value === 'book' ? `本书：${props.comic.title}` : '全局通用')

async function loadScope() {
  busy.value = true; error.value = ''
  try {
    const [rec, eff] = await Promise.all([
      getGlossary(activeScopeKey.value),
      getEffectiveGlossary(props.comic),
    ])
    entries.value = (rec?.entries || []).map(item => ({ ...item }))
    effectiveCount.value = eff.length
  } catch {
    error.value = '无法读取术语表。'
  } finally {
    busy.value = false
  }
}

watch(() => props.modelValue, (value) => {
  open.value = value
  if (value) { message.value = ''; error.value = ''; void loadScope() }
}, { immediate: true })

watch(scope, () => {
  if (open.value) { message.value = ''; void loadScope() }
})

function close() { emit('update:modelValue', false) }

function addEntry() {
  const source = draftSource.value.trim(), target = draftTarget.value.trim(), note = draftNote.value.trim()
  if (!source || !target) return
  const next = entries.value.filter(item => item.source !== source)
  next.unshift({ source, target, ...(note ? { note } : {}) })
  entries.value = next
  draftSource.value = ''; draftTarget.value = ''; draftNote.value = ''
}

function removeEntry(index: number) {
  entries.value = entries.value.filter((_, idx) => idx !== index)
}

async function saveCurrent() {
  busy.value = true; error.value = ''; message.value = ''
  try {
    if (!entries.value.length) await deleteGlossary(activeScopeKey.value)
    else await saveGlossary({ scopeKey: activeScopeKey.value, label: activeScopeLabel.value, entries: entries.value, updatedAt: Date.now() })
    effectiveCount.value = (await getEffectiveGlossary(props.comic)).length
    message.value = '术语表已保存，后续翻译将优先套用这些词条。'
    emit('updated')
  } catch {
    error.value = '术语表保存失败，请重试。'
  } finally {
    busy.value = false
  }
}

async function onImportFile(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0]
  ;(event.target as HTMLInputElement).value = ''
  if (!file) return
  try {
    const text = await file.text()
    const parsed = parseGlossaryText(text)
    if (!parsed.length) { error.value = '未识别到有效词条（支持“原文=译文”“原文->译文”或 Tab 分隔）。'; return }
    const merged = new Map(entries.value.map(item => [item.source, item]))
    for (const item of parsed) merged.set(item.source, item)
    entries.value = [...merged.values()]
    error.value = ''
    message.value = `已导入 ${parsed.length} 条词条，请点击“保存术语表”生效。`
  } catch {
    error.value = '读取词表文件失败。'
  }
}

function exportGlossary() {
  const lines = entries.value.map(item => `${item.source}\t${item.target}${item.note ? `\t${item.note}` : ''}`).join('\n')
  const url = URL.createObjectURL(new Blob([lines], { type: 'text/plain;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `${(activeScopeLabel.value || 'glossary').replace(/[\\/:*?"<>|]/g, '_')}-术语表.txt`
  document.body.appendChild(link)
  try { link.click() } finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000) }
}
</script>

<template>
  <Transition name="view">
    <div v-if="modelValue" class="translation-settings-scrim" @click.self="close" @keydown.esc.stop.prevent="close" @keydown="overlay.trap($event)" @wheel.stop @pointerdown.stop>
      <section ref="dialog" role="dialog" aria-modal="true" aria-labelledby="glossary-title" class="translation-settings-card card">
        <header class="translation-row justify-between">
          <div>
            <h2 id="glossary-title" class="mt-1 text-xl">术语表与专有名词</h2>
            <p class="translation-muted text-xs mt-1">当前对本书生效共 {{ effectiveCount }} 条（按 全局 → 系列 → 本书 合并）</p>
          </div>
          <button type="button" class="icon-button" aria-label="关闭术语表" @click="close"><Icon name="x" /></button>
        </header>

        <div class="seg mt-4">
          <button type="button" class="seg-item flex-1" :class="{ 'is-active': scope === 'series' }" @click="scope = 'series'">系列（{{ scopes.seriesLabel }}）</button>
          <button type="button" class="seg-item flex-1" :class="{ 'is-active': scope === 'book' }" @click="scope = 'book'">仅本书</button>
          <button type="button" class="seg-item flex-1" :class="{ 'is-active': scope === 'global' }" @click="scope = 'global'">全局通用</button>
        </div>

        <form class="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto]" @submit.prevent="addEntry">
          <input v-model="draftSource" class="translation-input" placeholder="原文词条（如：ルフィ）" maxlength="120" />
          <input v-model="draftTarget" class="translation-input" placeholder="译文（如：路飞）" maxlength="120" />
          <button type="submit" class="comic-btn comic-btn--accent" :disabled="!draftSource.trim() || !draftTarget.trim()">添加</button>
          <input v-model="draftNote" class="translation-input sm:col-span-3" placeholder="可选备注（如角色性别/口癖，供大模型参考）" maxlength="120" />
        </form>

        <div class="translation-row flex-wrap mt-3">
          <button type="button" class="comic-btn" @click="importInput?.click()"><Icon name="upload" :size="15" />导入词表 (.txt/.tsv)</button>
          <button type="button" class="comic-btn" :disabled="!entries.length" @click="exportGlossary"><Icon name="download" :size="15" />导出当前作用域</button>
          <input ref="importInput" type="file" accept=".txt,.tsv,.csv" hidden @change="onImportFile" />
        </div>

        <ul v-if="entries.length" class="mt-4 max-h-60 space-y-2 overflow-y-auto pr-1">
          <li v-for="(entry, index) in entries" :key="entry.source" class="flex items-center gap-2 rounded-lg border border-[color:var(--line)] p-2 text-sm">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2 font-medium"><span class="truncate">{{ entry.source }}</span><Icon name="arrow-right" :size="14" /><span class="truncate text-[color:var(--accent)]">{{ entry.target }}</span></div>
              <p v-if="entry.note" class="translation-muted text-xs truncate">{{ entry.note }}</p>
            </div>
            <button type="button" class="icon-button" aria-label="删除词条" @click="removeEntry(index)"><Icon name="trash-2" :size="15" /></button>
          </li>
        </ul>
        <p v-else class="translation-muted mt-4 py-4 text-center text-sm">此作用域暂无词条，支持手动添加或导入 Sakura / Tab 格式词表。</p>

        <p v-if="message" class="translation-muted mt-3" role="status">{{ message }}</p>
        <p v-if="error" class="translation-error mt-3" role="alert">{{ error }}</p>

        <div class="translation-row justify-end mt-4">
          <button type="button" class="comic-btn" @click="close">关闭</button>
          <button type="button" class="comic-btn comic-btn--accent" :disabled="busy" @click="saveCurrent">{{ busy ? '保存中…' : '保存术语表' }}</button>
        </div>
      </section>
    </div>
  </Transition>
</template>
