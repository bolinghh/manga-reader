<script setup lang="ts">
import type { TranslationBlock, TranslationRecord, TypesettingEdit } from '../types/translation'
import { translationLanguages, useTranslationSettings } from '../stores/translation'
import { TYPESETTING_FONTS } from '../services/typesettingRenderer'
import Icon from './Icon.vue'
import TranslationText from './TranslationText.vue'
import TypesettingEditor from './TypesettingEditor.vue'
const settings = useTranslationSettings()
defineProps<{
  pageIndex: number; records: TranslationRecord[]; busy: boolean; busyPage: number | null; phase: string; error: string; notice: string; ready: boolean
  sourceLanguage: string; targetLanguage: string; activeId: string | null; displayMode?: 'point' | 'typeset'; edits?: Record<number, Record<string, TypesettingEdit>>
  exporting?: boolean; exportStatus?: string; prefetching?: boolean; prefetchPage?: number | null; editingTypeset?: boolean; glossaryCount?: number
}>()
const emit = defineEmits<{
  (e: 'close'): void; (e: 'settings'): void; (e: 'translate', force: boolean): void; (e: 'region'): void; (e: 'cancel'): void; (e: 'retry'): void; (e: 'clear'): void
  (e: 'batch'): void; (e: 'glossary'): void
  (e: 'display-mode', value: 'point' | 'typeset'): void; (e: 'geometry'): void; (e: 'edit-typesetting', page: number, id: string, value: Partial<TypesettingEdit> | null): void
  (e: 'export-page'): void; (e: 'export-book'): void; (e: 'cancel-export'): void; (e: 'peek-original', value: boolean): void; (e: 'toggle-edit-typeset'): void
  (e: 'update:sourceLanguage', value: string): void; (e: 'update:targetLanguage', value: string): void
  (e: 'locate', pageIndex: number, block: TranslationBlock): void; (e: 'correct', pageIndex: number, id: string, source: string): void
}>()
</script>
<template>
  <aside class="translation-panel" aria-labelledby="translation-panel-title" @wheel.stop @pointerdown.stop @touchstart.stop>
    <header class="translation-panel-header">
      <div><h2 id="translation-panel-title" class="text-lg">译文对照 <span class="translation-muted text-xs">第 {{ pageIndex + 1 }} 页</span></h2></div>
      <div class="translation-row">
        <button type="button" class="icon-button" title="翻译服务设置" aria-label="翻译服务设置" @click="emit('settings')"><Icon name="settings" :size="17" /></button>
        <button type="button" class="icon-button" title="收起对照侧栏" aria-label="收起对照侧栏" @click="emit('close')"><Icon name="x" :size="17" /></button>
      </div>
    </header>
    <div class="translation-panel-body">
    <div class="translation-panel-controls">
      <div class="translation-row mb-3" aria-label="译文显示方式"><button class="comic-btn flex-1" :aria-pressed="displayMode !== 'typeset'" @click="emit('display-mode', 'point')">点读</button><button class="comic-btn flex-1" :aria-pressed="displayMode === 'typeset'" @click="emit('display-mode', 'typeset')">嵌字</button></div>
      <p v-if="displayMode === 'typeset'" class="translation-muted mb-3">自动替换纯色、渐变及浅纹理气泡；安装可选 LaMa 模型后还可自动修复复杂背景与无边框文字。未处理区域保留原文；可开启画布拖拽或在下方调整样式。</p>
      <div class="translation-language-row">
        <label>原文<select :value="sourceLanguage" :disabled="busy" class="translation-input" @change="emit('update:sourceLanguage', ($event.target as HTMLSelectElement).value)"><option v-for="language in translationLanguages" :key="language.value" :value="language.value">{{ language.label }}</option></select></label>
        <Icon name="arrow-right" :size="16" />
        <label>译文<select :value="targetLanguage" :disabled="busy" class="translation-input" @change="emit('update:targetLanguage', ($event.target as HTMLSelectElement).value)"><option v-for="language in translationLanguages.filter((l) => l.value !== 'auto')" :key="language.value" :value="language.value">{{ language.label }}</option></select></label>
      </div>
      <div class="translation-row mt-3">
        <button type="button" class="comic-btn comic-btn--accent flex-1" :disabled="busy" @click="ready ? emit('translate', false) : emit('settings')"><Icon name="languages" :size="16" />{{ ready ? '翻译当前页' : '配置翻译服务' }}</button>
        <button type="button" class="comic-btn" :disabled="busy" @click="emit('region')"><Icon name="scan-line" :size="16" />框选</button>
      </div>
      <div v-if="busy" class="translation-row mt-3" role="status" aria-live="polite"><span class="translation-spinner" /><span class="translation-muted flex-1">第 {{ (busyPage ?? pageIndex) + 1 }} 页 · {{ phase }}</span><button type="button" class="translation-link" @click="emit('cancel')">取消</button></div>
      <div v-else-if="prefetching && prefetchPage != null" class="translation-row mt-2" role="status" aria-live="polite"><span class="translation-muted text-xs">后台预译第 {{ prefetchPage + 1 }} 页…</span></div>
      <div class="translation-row flex-wrap mt-3 text-xs">
        <label class="translation-row cursor-pointer"><input v-model="settings.autoTranslate" type="checkbox" /><span>翻页自动翻译</span></label>
        <label class="translation-row cursor-pointer"><input v-model="settings.prefetchNext" type="checkbox" /><span>预译下一页</span></label>
      </div>
      <p v-if="notice" role="status" class="translation-muted mt-3">{{ notice }}</p>
      <div v-if="error" role="alert" class="translation-error mt-3"><p>{{ error }}</p><button type="button" class="translation-link mt-2" @click="emit('retry')">重试</button><button type="button" class="translation-link ml-3" @click="emit('settings')">检查设置</button></div>
    </div>
    <div class="translation-row px-4 mb-3">
      <button type="button" class="comic-btn flex-1" :disabled="!ready" @click="emit('batch')"><Icon name="layers" :size="16" />批量翻译</button>
      <button type="button" class="comic-btn" @click="emit('glossary')"><Icon name="books" :size="16" />术语表{{ glossaryCount ? ` (${glossaryCount})` : '' }}</button>
    </div>
    <div v-if="displayMode === 'typeset'" class="px-4 pb-3 space-y-2">
      <div class="translation-row flex-wrap">
        <button type="button" class="comic-btn" title="按住对比原图（快捷键 Alt）" @pointerdown="emit('peek-original', true)" @pointerup="emit('peek-original', false)" @pointerleave="emit('peek-original', false)" @pointercancel="emit('peek-original', false)"><Icon name="eye" :size="15" />按住看原图</button>
        <button type="button" class="comic-btn" :aria-pressed="!!editingTypeset" @click="emit('toggle-edit-typeset')"><Icon name="edit" :size="15" />{{ editingTypeset ? '完成拖拽' : '拖拽调框' }}</button>
        <button class="comic-btn" :disabled="busy || exporting" @click="emit('geometry')">补充气泡边界</button>
        <button class="comic-btn" :disabled="busy || exporting" @click="emit('export-page')">导出本页 PNG</button>
        <button class="comic-btn" :disabled="busy || exporting" @click="emit('export-book')">导出整本 CBZ</button>
      </div>
      <label class="translation-row text-xs">
        <span class="shrink-0 text-[color:var(--text-dim)]">默认字体</span>
        <select v-model="settings.defaultTypesetFont" class="translation-input !min-h-8 !py-1 text-xs">
          <option v-for="font in TYPESETTING_FONTS" :key="font.key" :value="font.key">{{ font.label }}</option>
        </select>
      </label>
      <p v-if="exportStatus" role="status" class="translation-muted mt-2">{{ exportStatus }}</p>
      <button v-if="exporting" class="translation-link mt-2" @click="emit('cancel-export')">取消导出</button>
    </div>
    <div class="translation-panel-results">
      <template v-if="records.some((record) => record.blocks.length)">
        <section v-for="record in records" :key="record.pageIndex">
          <h3 v-if="records.length > 1" class="translation-muted mb-2">第 {{ record.pageIndex + 1 }} 页</h3>
          <article v-for="(block, index) in record.blocks" :key="block.id" class="translation-entry" :class="{ 'is-active': activeId === `${record.pageIndex}:${block.id}` }">
            <button type="button" class="translation-locate" @click="emit('locate', record.pageIndex, block)"><span class="translation-entry-number">{{ String(index + 1).padStart(2, '0') }}</span><span>对白 {{ index + 1 }}</span><Icon name="locate" :size="14" /></button>
            <TranslationText :block="block" :busy="busy" @correct="emit('correct', record.pageIndex, block.id, $event)" />
            <TypesettingEditor v-if="displayMode === 'typeset'" :block="block" :edit="edits?.[record.pageIndex]?.[block.id]" :busy="busy || !!exporting" @save="emit('edit-typesetting', record.pageIndex, block.id, $event)" />
          </article>
        </section>
      </template>
      <div v-else class="translation-empty"><Icon name="languages" :size="30" /><p class="mt-3 font-semibold">读懂每一段对白</p><p class="translation-muted mt-2">翻译当前页后，点击漫画中的编号查看译文。漏掉的文字可以框选补译。</p></div>
    </div>
    </div>
    <footer class="translation-panel-footer"><button type="button" class="translation-link" :disabled="busy || !ready" @click="emit('translate', true)"><Icon name="refresh" :size="14" />重新识别本页</button><button type="button" class="translation-link" :disabled="busy" @click="emit('clear')">清除此书缓存</button></footer>
  </aside>
</template>
