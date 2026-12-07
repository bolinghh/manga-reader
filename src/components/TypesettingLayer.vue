<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import type { TranslationBlock, TypesettingEdit } from '../types/translation'
import { renderTypesetting } from '../services/typesettingRenderer'
const props = defineProps<{ blocks: TranslationBlock[]; edits?: Record<string, TypesettingEdit>; targetLanguage?: string; defaultFontFamily?: string; width: number; height: number }>()
const container = ref<HTMLElement>(), error = ref('')
let generation = 0
let rafId = 0

async function draw(current: number) {
  error.value = ''
  try {
    const scale = Math.min(1, 1600 / props.width, 32760 / props.height, Math.sqrt(12_000_000 / (props.width * props.height)))
    const targetW = Math.max(1, Math.round(props.width * scale))
    const targetH = Math.max(1, Math.round(props.height * scale))
    const existing = container.value?.querySelector('canvas') || undefined
    const result = await renderTypesetting(
      targetW,
      targetH,
      props.blocks,
      props.edits,
      { targetLanguage: props.targetLanguage, defaultFontFamily: props.defaultFontFamily },
      existing,
    )
    if (current !== generation) { if (!existing) result.canvas.width = 0; return }
    error.value = result.issues.length ? `${result.issues.length} 处保留原文：${[...new Set(result.issues.map(issue => issue.reason))].slice(0, 2).join('；')}` : ''
    if (!existing) {
      result.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none'
      container.value?.replaceChildren(result.canvas)
    }
  } catch (cause) {
    if (current === generation) error.value = cause instanceof Error ? cause.message : '嵌字加载失败'
  }
}

function renderSignature() {
  const editEntries = props.edits ? Object.values(props.edits).map(e => `${e.key}:${e.translation ?? ''}:${e.fontSize ?? ''}:${e.skip ?? ''}:${e.direction ?? ''}:${e.fontFamily ?? ''}:${e.fontWeight ?? ''}:${e.fgColor ?? ''}:${e.bgColor ?? ''}:${e.strokeColor ?? ''}:${e.strokeWidth ?? ''}:${e.lineHeight ?? ''}:${e.layoutRect?.x ?? ''},${e.layoutRect?.y ?? ''},${e.layoutRect?.width ?? ''},${e.layoutRect?.height ?? ''}:${e.eraseRect?.x ?? ''},${e.eraseRect?.y ?? ''},${e.eraseRect?.width ?? ''},${e.eraseRect?.height ?? ''}`).join('|') : ''
  return `${props.width}x${props.height}|${props.targetLanguage ?? ''}|${props.defaultFontFamily ?? ''}|${props.blocks.length}|${editEntries}`
}

watch(() => [props.blocks, props.edits, renderSignature()] as const, () => {
  const current = ++generation
  if (rafId) cancelAnimationFrame(rafId)
  rafId = requestAnimationFrame(() => { rafId = 0; void draw(current) })
}, { immediate: true, flush: 'post' })

onBeforeUnmount(() => {
  generation++
  if (rafId) cancelAnimationFrame(rafId)
  const canvas = container.value?.querySelector('canvas')
  if (canvas) canvas.width = 0
})
</script>
<template><div ref="container" class="absolute inset-0 pointer-events-none" /><span v-if="error" class="absolute bottom-1 left-1 bg-white text-black text-xs p-1" role="status">{{ error }}</span></template>
