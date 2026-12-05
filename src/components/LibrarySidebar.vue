<script setup lang="ts">
import { computed } from 'vue'
import type { Comic } from '../types'
import { tagLabel } from '../stores/library'
import Icon from './Icon.vue'
import BrandMark from './BrandMark.vue'
import ThemeToggle from './ThemeToggle.vue'

type Shelf = 'all' | 'unread' | 'reading' | 'completed' | 'favorite' | 'source-issues'
const props = defineProps<{ comics: Comic[]; shelf: Shelf; tags: string[]; activeTag: string | null; activeJobs: number; drawerOpen: boolean }>()
const emit = defineEmits<{
  (e: 'shelf', value: Shelf): void
  (e: 'tag', value: string | null): void
  (e: 'bookmarks'): void
  (e: 'jobs'): void
  (e: 'close'): void
}>()
const shelves: { value: Shelf; label: string; icon: string }[] = [
  { value: 'all', label: '全部漫画', icon: 'grid' },
  { value: 'unread', label: '未开始', icon: 'book-open' },
  { value: 'reading', label: '阅读中', icon: 'clock' },
  { value: 'completed', label: '已完成', icon: 'check' },
  { value: 'favorite', label: '收藏', icon: 'bookmark' },
  { value: 'source-issues', label: '来源异常', icon: 'alert-triangle' },
]
const counts = computed(() => ({
  all: props.comics.length,
  unread: props.comics.filter(c => c.lastReadAt <= 0).length,
  reading: props.comics.filter(c => c.lastReadAt > 0 && (!c.totalPages || c.lastPosition < c.totalPages)).length,
  completed: props.comics.filter(c => !!c.totalPages && c.lastPosition >= c.totalPages).length,
  favorite: props.comics.filter(c => c.favorite).length,
  'source-issues': props.comics.filter(c => c.source.status && c.source.status !== 'available').length,
}))
</script>

<template>
  <div class="sidebar-brand">
    <BrandMark />
    <div><strong>Manga Reader</strong></div>
    <button v-if="drawerOpen" class="icon-button sidebar-close" aria-label="关闭侧栏" @click="emit('close')"><Icon name="x" /></button>
  </div>
  <div class="sidebar-scroll">
    <nav class="sidebar-section" aria-label="智能书架与排序">
      <p class="sidebar-label">书库</p>
      <button v-for="item in shelves" :key="item.value" class="sidebar-item" :class="{ 'is-active': shelf === item.value }" :aria-label="item.label" :aria-pressed="shelf === item.value" @click="emit('shelf', item.value)">
        <Icon :name="item.icon" :size="18" :stroke-width="1.7" /><span>{{ item.label }}</span><span v-if="counts[item.value]" class="sidebar-count" aria-hidden="true">{{ counts[item.value] }}</span>
      </button>
    </nav>
    <nav class="sidebar-section" aria-label="书库工具">
      <p class="sidebar-label">阅读工具</p>
      <button class="sidebar-item" aria-label="书签" @click="emit('bookmarks')"><Icon name="bookmark" :size="18" :stroke-width="1.7" /><span>书签</span></button>
      <button class="sidebar-item" aria-label="翻译任务" @click="emit('jobs')"><Icon name="languages" :size="18" :stroke-width="1.7" /><span>翻译任务</span><span v-if="activeJobs" class="sidebar-count">{{ activeJobs }}</span></button>
    </nav>
    <nav v-if="tags.length" class="sidebar-section" aria-label="书库筛选">
      <p class="sidebar-label">标签</p>
      <button class="sidebar-item" :class="{ 'is-active': activeTag === null }" :aria-pressed="activeTag === null" @click="emit('tag', null)"><Icon name="tag" :size="17" :stroke-width="1.7" /><span>全部标签</span></button>
      <button v-for="tag in tags" :key="tag" class="sidebar-item" :class="{ 'is-active': activeTag === tag }" :aria-pressed="activeTag === tag" :title="tagLabel(tag)" @click="emit('tag', tag)"><span class="sidebar-tag-dot" aria-hidden="true" /><span>{{ tagLabel(tag) }}</span></button>
    </nav>
  </div>
  <div class="sidebar-footer"><span class="sidebar-label">外观</span><ThemeToggle /></div>
</template>
