<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { TranslationActivation, TranslationLayerState, TranslationRect, TranslationSelection } from '../types/translation'
import { pagePoint } from '../utils/translationImage'
import TypesettingLayer from './TypesettingLayer.vue'

const props = defineProps<{ pageIndex: number; state?: TranslationLayerState; rotation: number }>()
const emit = defineEmits<{
  (e: 'select', value: TranslationActivation): void
  (e: 'region', value: TranslationSelection): void
  (e: 'typeset-move', value: { pageIndex: number; blockId: string; layoutRect: TranslationRect }): void
}>()
const surface = ref<HTMLElement>()
const dimensions = ref({ width: 1600, height: 2400 })
let resize: ResizeObserver | undefined
watch(surface, element => {
  resize?.disconnect()
  if (!element) return
  const measure = () => {
    const image = element.parentElement?.querySelector('img')
    const width = image?.naturalWidth || element.clientWidth, height = image?.naturalHeight || element.clientHeight
    if (width && height) dimensions.value = { width, height }
  }
  measure(); resize = new ResizeObserver(measure); resize.observe(element)
}, { flush: 'post' })
onBeforeUnmount(() => resize?.disconnect())
const start = ref<{ x: number; y: number } | null>(null)
const end = ref<{ x: number; y: number } | null>(null)
let pointer: number | null = null
const blocks = computed(() => props.state?.pages[props.pageIndex] || [])
const selection = computed<TranslationRect | null>(() => start.value && end.value ? { x: Math.min(start.value.x, end.value.x), y: Math.min(start.value.y, end.value.y), width: Math.abs(end.value.x - start.value.x), height: Math.abs(end.value.y - start.value.y) } : null)
const boxStyle = (rect: TranslationRect) => ({ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` })
const editingMode = computed(() => props.state?.displayMode === 'typeset' && !!props.state?.editingTypeset && !props.state?.selecting && !props.state?.peekingOriginal)

// 画布拖拽/缩放排版框状态
type HandleMode = 'move' | 'nw' | 'ne' | 'sw' | 'se'
const dragState = ref<{ blockId: string; mode: HandleMode; pointerId: number; originPoint: { x: number; y: number }; originRect: TranslationRect; rect: TranslationRect } | null>(null)

function effectiveLayoutRect(block: typeof blocks.value[number]): TranslationRect {
  if (dragState.value?.blockId === block.id) return dragState.value.rect
  return props.state?.edits?.[props.pageIndex]?.[block.id]?.layoutRect || block.typesetting?.layoutRect || block.rect
}

function clampRect(r: TranslationRect): TranslationRect {
  const minSize = 0.03
  const width = Math.min(1, Math.max(minSize, r.width))
  const height = Math.min(1, Math.max(minSize, r.height))
  const x = Math.min(1 - width, Math.max(0, r.x))
  const y = Math.min(1 - height, Math.max(0, r.y))
  return { x, y, width, height }
}

function startBoxDrag(event: PointerEvent, block: typeof blocks.value[number], mode: HandleMode) {
  if (!editingMode.value || event.button !== 0 || !surface.value) return
  event.preventDefault()
  event.stopPropagation()
  const originRect = { ...effectiveLayoutRect(block) }
  const originPoint = pagePoint(event.clientX, event.clientY, surface.value.getBoundingClientRect(), props.rotation)
  dragState.value = { blockId: block.id, mode, pointerId: event.pointerId, originPoint, originRect, rect: { ...originRect } }
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}

function moveBoxDrag(event: PointerEvent) {
  const drag = dragState.value
  if (!drag || drag.pointerId !== event.pointerId || !surface.value) return
  event.stopPropagation()
  const pt = pagePoint(event.clientX, event.clientY, surface.value.getBoundingClientRect(), props.rotation)
  const dx = pt.x - drag.originPoint.x
  const dy = pt.y - drag.originPoint.y
  const o = drag.originRect
  const minSize = 0.03
  if (drag.mode === 'move') {
    drag.rect = clampRect({ x: o.x + dx, y: o.y + dy, width: o.width, height: o.height })
  } else {
    let left = o.x, top = o.y, right = o.x + o.width, bottom = o.y + o.height
    if (drag.mode === 'nw' || drag.mode === 'sw') left = Math.min(right - minSize, Math.max(0, o.x + dx))
    if (drag.mode === 'ne' || drag.mode === 'se') right = Math.max(left + minSize, Math.min(1, o.x + o.width + dx))
    if (drag.mode === 'nw' || drag.mode === 'ne') top = Math.min(bottom - minSize, Math.max(0, o.y + dy))
    if (drag.mode === 'sw' || drag.mode === 'se') bottom = Math.max(top + minSize, Math.min(1, o.y + o.height + dy))
    drag.rect = { x: left, y: top, width: right - left, height: bottom - top }
  }
}

function endBoxDrag(event: PointerEvent) {
  const drag = dragState.value
  if (!drag || drag.pointerId !== event.pointerId) return
  moveBoxDrag(event)
  const finalRect = dragState.value ? { ...dragState.value.rect } : null
  const blockId = drag.blockId
  const el = event.currentTarget as HTMLElement | null
  if (el?.hasPointerCapture?.(event.pointerId)) el.releasePointerCapture(event.pointerId)
  dragState.value = null
  if (finalRect) emit('typeset-move', { pageIndex: props.pageIndex, blockId, layoutRect: finalRect })
}

function cancelBoxDrag() { dragState.value = null }

function reset() { start.value = null; end.value = null; pointer = null }
watch(() => props.state?.selecting, reset)
watch(editingMode, (on) => { if (!on) dragState.value = null })
function down(event: PointerEvent) {
  if (!props.state?.selecting || event.button !== 0 || !surface.value) return
  event.preventDefault()
  pointer = event.pointerId
  start.value = pagePoint(event.clientX, event.clientY, surface.value.getBoundingClientRect(), props.rotation)
  end.value = start.value
  surface.value.setPointerCapture(event.pointerId)
}
function move(event: PointerEvent) {
  if (pointer !== event.pointerId || !surface.value) return
  end.value = pagePoint(event.clientX, event.clientY, surface.value.getBoundingClientRect(), props.rotation)
}
function up(event: PointerEvent) {
  if (pointer !== event.pointerId) return
  move(event)
  const rect = selection.value
  const bounds = surface.value?.getBoundingClientRect()
  if (surface.value?.hasPointerCapture(event.pointerId)) surface.value.releasePointerCapture(event.pointerId)
  reset()
  if (rect && bounds && rect.width * bounds.width > 8 && rect.height * bounds.height > 8) emit('region', { pageIndex: props.pageIndex, rect })
}
function activate(event: MouseEvent, block: typeof blocks.value[number]) {
  emit('select', { pageIndex: props.pageIndex, block, anchor: event.currentTarget as HTMLElement })
}
</script>

<template>
  <div v-if="state?.enabled" ref="surface" class="translation-layer" :class="{ 'is-selecting': state.selecting, 'is-peeking': state.peekingOriginal, 'is-editing-typeset': editingMode }" :data-translation-page="pageIndex"
    @pointerdown.stop="down" @pointermove.stop="move" @pointerup.stop="up" @pointercancel.stop="reset" @lostpointercapture="reset" @touchstart.stop @touchmove.stop @touchend.stop @click.stop>
    <TypesettingLayer v-if="state.displayMode === 'typeset'" :blocks="blocks" :edits="state.edits?.[pageIndex]" :target-language="state.targetLanguage" :default-font-family="state.defaultFontFamily" :width="dimensions.width" :height="dimensions.height" />
    <template v-if="editingMode">
      <div v-for="(block, index) in blocks" :key="`edit-${block.id}`" class="typeset-drag-box"
        :class="{ 'is-dragging': dragState?.blockId === block.id }"
        :style="boxStyle(effectiveLayoutRect(block))"
        @pointerdown="startBoxDrag($event, block, 'move')" @pointermove="moveBoxDrag" @pointerup="endBoxDrag" @pointercancel="cancelBoxDrag">
        <span class="translation-region-number" :style="{ transform: `rotate(${-rotation}deg)` }">{{ index + 1 }}</span>
        <span v-for="handle in (['nw', 'ne', 'sw', 'se'] as const)" :key="handle"
          class="typeset-drag-handle" :class="`is-${handle}`"
          @pointerdown="startBoxDrag($event, block, handle)" @pointermove="moveBoxDrag" @pointerup="endBoxDrag" @pointercancel="cancelBoxDrag" />
      </div>
    </template>
    <template v-else>
      <button v-for="(block, index) in blocks" v-show="!state.selecting" :key="block.id" type="button" class="translation-region"
        :class="{ 'is-active': state.activeId === `${pageIndex}:${block.id}` }" :style="boxStyle(block.rect)" :data-block-id="block.id"
        :aria-label="`对白 ${index + 1}：${block.translation}`" :title="`查看对白 ${index + 1} 的译文`" @click="activate($event, block)">
        <span class="translation-region-number" :style="{ transform: `rotate(${-rotation}deg)` }">{{ index + 1 }}</span>
      </button>
    </template>
    <div v-if="selection" class="translation-selection" :style="boxStyle(selection)" />
  </div>
</template>
