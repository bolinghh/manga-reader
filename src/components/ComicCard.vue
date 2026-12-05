<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { Comic } from '../types'
import { useLibrary } from '../stores/library'
import Icon from './Icon.vue'
import { focusFirst, navigateMenu } from '../utils/focus'
import { sourceIssueLabel } from '../utils/library'

const props = defineProps<{ comic: Comic; compact?: boolean; selectable?: boolean; selected?: boolean; index?: number }>()
const emit = defineEmits<{
  (e: 'open', c: Comic): void
  (e: 'remove', id: string): void
  (e: 'edit', comic: Comic): void
  (e: 'reset', id: string): void
  (e: 'favorite', id: string): void
  (e: 'rescan', id: string): void
  (e: 'relink', id: string): void
  (e: 'delete-source', comic: Comic): void
  (e: 'toggle', id: string): void
}>()
const menuOpen = ref(false)
const lib = useLibrary()
const coverUrl = ref('')
let coverGeneration = 0
const menuTrigger = ref<HTMLButtonElement>()
const menuEl = ref<HTMLElement>()
const menuStyle = ref<Record<string, string>>({})

const badge = computed(() => (props.comic.format === 'pdf' ? 'PDF' : '图片'))
const progress = computed(() =>
  props.comic.totalPages ? Math.min(100, Math.round((props.comic.lastPosition / props.comic.totalPages) * 100)) : 0
)
const readingProgress = computed(() =>
  props.comic.lastReadAt > 0 && !!props.comic.totalPages
    ? `，已读 ${props.comic.lastPosition} / ${props.comic.totalPages} 页，${progress.value}%`
    : ''
)

function activate() {
  props.selectable ? emit('toggle', props.comic.id) : emit('open', props.comic)
}

function positionMenu() {
  const trigger = menuTrigger.value
  if (!trigger) return
  const rect = trigger.getBoundingClientRect()
  const width = 176
  const viewportGap = 12
  const height = menuEl.value?.offsetHeight || 220
  const left = Math.min(
    Math.max(viewportGap, rect.right - width),
    Math.max(viewportGap, window.innerWidth - width - viewportGap),
  )
  let top = rect.bottom + 6
  if (top + height > window.innerHeight - viewportGap) top = Math.max(viewportGap, rect.top - height - 6)
  menuStyle.value = { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` }
}

async function toggleMenu() {
  menuOpen.value = !menuOpen.value
  if (menuOpen.value) {
    positionMenu()
    await nextTick()
    positionMenu()
    focusFirst(menuEl.value)
  }
}

function closeMenu(restoreFocus = true) {
  menuOpen.value = false
  if (restoreFocus) nextTick(() => menuTrigger.value?.focus())
}

function onOutsidePointer(event: PointerEvent) {
  const target = event.target as Node
  if (!menuEl.value?.contains(target) && !menuTrigger.value?.contains(target)) closeMenu(false)
}

function onViewportChange() {
  if (menuOpen.value) closeMenu(false)
}

watch(menuOpen, (open) => {
  if (open) {
    window.addEventListener('pointerdown', onOutsidePointer, true)
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
  } else {
    window.removeEventListener('pointerdown', onOutsidePointer, true)
    window.removeEventListener('resize', onViewportChange)
    window.removeEventListener('scroll', onViewportChange, true)
  }
})

watch(() => props.comic.id, async (id, previous) => {
  const generation = ++coverGeneration
  if (previous) lib.releaseCoverUrl(previous)
  const url = await lib.acquireCoverUrl(id, props.comic.cover)
  if (generation === coverGeneration) coverUrl.value = url
  else lib.releaseCoverUrl(id)
}, { immediate: true })

onBeforeUnmount(() => {
  coverGeneration++
  lib.releaseCoverUrl(props.comic.id)
  window.removeEventListener('pointerdown', onOutsidePointer, true)
  window.removeEventListener('resize', onViewportChange)
  window.removeEventListener('scroll', onViewportChange, true)
})
</script>

<template>
  <article class="comic-card group relative" :class="{ 'comic-card--compact': compact, 'is-selected': selected, 'has-progress': comic.lastReadAt > 0 && !!comic.totalPages }">
    <button type="button" class="comic-card__body" :aria-label="selectable ? `${selected ? '取消选择' : '选择'} ${comic.title}` : `打开 ${comic.title}${readingProgress}`" :aria-pressed="selectable ? !!selected : undefined" @click="activate">
      <div class="comic-card__cover">
        <img v-if="coverUrl" :src="coverUrl" :alt="`${comic.title} 封面`" loading="lazy" />
        <div v-else class="comic-card__placeholder"><Icon name="book-open" :size="compact ? 24 : 36" :stroke-width="1.4" /></div>
        <span v-if="selectable" class="comic-card__selection" :class="{ 'is-selected': selected }" aria-hidden="true"><Icon v-if="selected" name="check" :size="15" /></span>
        <span v-if="sourceIssueLabel(comic.source)" class="comic-card__source-issue"><Icon name="alert-triangle" :size="13" />{{ sourceIssueLabel(comic.source) }}</span>
      </div>
      <div class="comic-card__info">
        <h3 :title="comic.title">{{ comic.title }}</h3>
        <p v-if="!compact">{{ badge }} · {{ comic.totalPages ? `${comic.totalPages} 页` : '页数未知' }}</p>
        <p v-else class="tabular-nums">{{ comic.lastPosition }} / {{ comic.totalPages || '—' }} 页 · {{ progress }}%</p>
        <div v-if="!compact && comic.lastReadAt > 0 && comic.totalPages" class="comic-card__reading tabular-nums"><span>已读 {{ comic.lastPosition }} / {{ comic.totalPages }}</span><strong>{{ progress }}%</strong></div>
        <div v-if="comic.totalPages && (compact || comic.lastReadAt > 0)" class="comic-card__progress" aria-hidden="true"><span :style="{ width: progress + '%' }" /></div>
        <span v-if="compact" class="comic-card__continue">继续阅读<Icon name="arrow-right" :size="13" /></span>
      </div>
    </button>
    <button v-if="!selectable" ref="menuTrigger" type="button" class="comic-card__menu" :aria-label="`${comic.title} 的管理菜单`" title="管理漫画" aria-haspopup="menu" :aria-expanded="menuOpen" @click.stop="toggleMenu"><Icon name="more-horizontal" :size="17" /></button>
  </article>

  <Teleport to="body">
    <Transition name="library-menu">
    <div
      v-if="menuOpen && !selectable"
      ref="menuEl"
      class="import-menu fixed z-[100] w-44"
      :style="menuStyle"
      role="menu"
      @keydown="navigateMenu($event, menuEl)"
      @keydown.esc.stop.prevent="closeMenu(true)"
    >
      <button class="import-menu__item" role="menuitem" @click="closeMenu(); emit('edit', comic)"><Icon name="edit" :size="16" /> 编辑书目</button>
      <button class="import-menu__item" role="menuitem" @click="closeMenu(); emit('favorite', comic.id)"><Icon name="bookmark" :size="16" /> {{ comic.favorite ? '取消收藏' : '加入收藏' }}</button>
      <button class="import-menu__item" role="menuitem" @click="closeMenu(); emit('reset', comic.id)"><Icon name="refresh" :size="16" /> 重置进度</button>
      <button v-if="comic.source.type === 'native-dir'" class="import-menu__item" role="menuitem" @click="closeMenu(); emit('rescan', comic.id)"><Icon name="scan-line" :size="16" /> 重新扫描</button>
      <button v-if="comic.source.type === 'native-dir' || comic.source.type === 'native-file'" class="import-menu__item" role="menuitem" @click="closeMenu(); emit('relink', comic.id)"><Icon name="folder-up" :size="16" /> 重新关联</button>
      <button v-else-if="sourceIssueLabel(comic.source)" class="import-menu__item" role="menuitem" @click="closeMenu(); emit('relink', comic.id)"><Icon name="folder-up" :size="16" /> {{ comic.source.type === 'input' || comic.source.type === 'web-cache' ? '重新导入' : '重新授权' }}</button>
      <button v-if="comic.source.type === 'native-dir' || comic.source.type === 'native-file'" class="import-menu__item text-[color:var(--danger)]" role="menuitem" @click="closeMenu(); emit('delete-source', comic)"><Icon name="trash-2" :size="16" /> 删除源文件</button>
      <button class="import-menu__item text-[color:var(--danger)]" role="menuitem" @click="closeMenu(); emit('remove', comic.id)"><Icon name="trash-2" :size="16" /> 移出书架</button>
    </div>
    </Transition>
  </Teleport>
</template>
