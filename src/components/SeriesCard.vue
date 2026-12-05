<script setup lang="ts">
import type { Comic } from '../types'
import ComicCover from './ComicCover.vue'
import Icon from './Icon.vue'
defineProps<{ series: string; comic: Comic; count: number; expanded: boolean; panelId: string }>()
const emit = defineEmits<{ (e: 'toggle'): void }>()
</script>

<template>
  <button type="button" class="series-card" :class="{ 'is-expanded': expanded }" :aria-label="`${expanded ? '收起' : '展开'} ${series}，${count} 话`" :aria-expanded="expanded" :aria-controls="panelId" @click="emit('toggle')">
    <div class="series-card__stack"><div class="series-card__cover"><ComicCover :comic="comic" :alt="`${series} 系列封面`" /></div><span class="series-card__badge"><Icon name="layers" :size="13" />{{ count }} 话</span></div>
    <div class="series-card__info"><h3 :title="series">{{ series }}</h3><p>{{ expanded ? '收起章节' : '查看系列' }}<Icon :name="expanded ? 'chevron-up' : 'chevron-down'" :size="14" /></p></div>
  </button>
</template>
