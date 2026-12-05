<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { useLibrary } from './stores/library'
import LibraryView from './components/LibraryView.vue'
import ReaderView from './components/ReaderView.vue'
import AppDialog from './components/AppDialog.vue'
import TranslationJobsDialog from './components/TranslationJobsDialog.vue'
import { useTranslationJobs } from './stores/translationJobs'
import { useTranslationSettings } from './stores/translation'
import ErrorBoundary from './components/ErrorBoundary.vue'
import { listenNativeDrops } from './services/nativeFiles'
import { useReaderSession } from './composables/useReaderSession'

const lib = useLibrary()
const translationJobs = useTranslationJobs()
const { view, activeComic, activeFiles, activeTargetPage, openComic, back } = useReaderSession(comic => lib.resolveFiles(comic))

let stopNativeDrop: (() => void) | undefined
onMounted(async () => {
  await lib.load()
  await useTranslationSettings().loadStoredCredentials().catch(() => undefined)
  await translationJobs.load()
  if (isTauri()) {
    const startupFiles = await invoke<string[]>('startup_files')
    if (startupFiles.length) {
      const result = await lib.importNativePaths(startupFiles)
      if (result.added[0]) await openComic(result.added[0])
    }
    stopNativeDrop = await listenNativeDrops(async (paths) => {
      const result = await lib.importNativePaths(paths)
      if (result.added[0]) await openComic(result.added[0])
    })
  }
})
onBeforeUnmount(() => {
  stopNativeDrop?.()
})

</script>

<template>
  <div class="relative h-full w-full overflow-hidden">
    <div class="app-backdrop" />

    <!-- 顶层错误边界: 组件异常时降级为可恢复界面, 而不是白屏 -->
    <ErrorBoundary>
      <Transition name="view" mode="out-in">
        <LibraryView v-if="view === 'library'" @open="openComic" />
        <ReaderView
          v-else
          :key="activeComic!.id"
          :comic="activeComic!"
          :files="activeFiles"
          :initial-page="activeTargetPage"
          @back="back"
          @open="openComic"
        />
      </Transition>
    </ErrorBoundary>

    <!-- 应用内主题化对话框(替代原生 confirm/alert) -->
    <AppDialog />
    <TranslationJobsDialog />
  </div>
</template>
