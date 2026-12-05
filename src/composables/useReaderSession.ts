import { onBeforeUnmount, ref } from 'vue'
import type { Comic, ReaderFile } from '../types'
import { closeNativeReaderFiles } from '../services/nativeReader'
import { alertDialog } from './useDialog'

export function useReaderSession(resolveFiles: (comic: Comic) => Promise<ReaderFile[]>) {
  let disposed = false
  onBeforeUnmount(() => {
    disposed = true; openGeneration++
    void closeNativeReaderFiles(activeFiles.value)
  })
  const view = ref<'library' | 'reader'>('library')
  const activeComic = ref<Comic | null>(null)
  const activeFiles = ref<ReaderFile[]>([])
  let openGeneration = 0

  const activeTargetPage = ref<number | null>(null)

  async function openComic(comic: Comic, targetPage?: number) {
    if (disposed) return
    const generation = ++openGeneration
    let files: ReaderFile[]
    try {
      files = await resolveFiles(comic)
    } catch (error: any) {
      if (generation !== openGeneration) return
      await alertDialog({ title: '无法打开', message: error?.message || '无法访问原文件，请重新关联。' })
      return
    }
    if (generation !== openGeneration) {
      await closeNativeReaderFiles(files)
      return
    }
    if (!files.length) {
      await alertDialog({ title: '无法打开', message: '该漫画的本地文件已失效，请重新导入。' })
      return
    }
    const previousFiles = activeFiles.value
    // 从书签进入时携带目标页码, 打开后自动跳到该书签页
    activeTargetPage.value = targetPage && targetPage >= 1 ? targetPage : null
    activeFiles.value = files
    activeComic.value = comic
    view.value = 'reader'
    await closeNativeReaderFiles(previousFiles)
  }

  function back() {
    openGeneration++
    void closeNativeReaderFiles(activeFiles.value)
    view.value = 'library'
    activeComic.value = null
    // 释放当前漫画的全部页面文件, 避免返回书架后仍被引用占用内存
    activeFiles.value = []
    activeTargetPage.value = null
  }

  return { view, activeComic, activeFiles, activeTargetPage, openComic, back }
}
