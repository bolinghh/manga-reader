import { computed, ref, watch, type Ref } from 'vue'
import type { Comic, ReaderUiState } from '../types'
import { useLibrary } from '../stores/library'

const FIT_ORDER = ['width', 'height', 'actual'] as const
export const clampReaderScale = (v: number) => Math.min(4, Math.max(0.4, v))

export function useReaderCore(options: {
  comic: () => Comic
  initialPage?: () => number | null | undefined
  onProgress: (p: { position: number; total: number }) => void
  onUiState: (state: ReaderUiState) => void
  onSwipeNext: () => void
  onSwipePrev: () => void
  pinchInWebtoon?: boolean
  onWebtoonPinchEnd?: () => void
}) {
  const lib = useLibrary()
  const comic = options.comic()
  const initPage = options.initialPage?.()
  const startPage = initPage && initPage >= 1 ? initPage : (comic.lastPosition || 1)
  const idx = ref(Math.max(0, startPage - 1))
  const currentIndex = ref(idx.value)
  const position = computed(() => currentIndex.value + 1)
  const readMode = ref<'page' | 'webtoon'>(comic.readMode ?? 'page')
  const mode = ref<'single' | 'double'>(comic.pageMode ?? 'single')
  const dir = ref<'ltr' | 'rtl'>(comic.pageDir ?? 'rtl')
  const fit = ref<'width' | 'height' | 'actual'>(comic.fit ?? 'width')
  const rotation = computed(() => options.comic().rotation || 0)
  const spreadOffset = computed(() => options.comic().spreadOffset || 0)
  const scale = ref(1)
  const webtoonScale = ref(1)
  const tx = ref(0)
  const ty = ref(0)
  const dragging = ref(false)

  function alignDoubleBase(index: number) {
    if (spreadOffset.value === 1) return index <= 0 ? 0 : Math.floor((index - 1) / 2) * 2 + 1
    return Math.floor(index / 2) * 2
  }
  function emitProgress(totalCount: number) {
    options.onProgress({ position: position.value, total: totalCount })
  }
  function resetZoom() {
    scale.value = 1; tx.value = 0; ty.value = 0; webtoonScale.value = 1
  }
  function setDir(target: 'ltr' | 'rtl') {
    if (dir.value === target) return
    dir.value = target
    lib.setPageDir(options.comic().id, dir.value)
  }
  function cycleFit(after?: () => void) {
    fit.value = FIT_ORDER[(FIT_ORDER.indexOf(fit.value) + 1) % FIT_ORDER.length]
    lib.setFitMode(options.comic().id, fit.value)
    after?.()
  }

  let sx = 0, sy = 0, stx = 0, sty = 0, sType = ''
  let pinchDist = 0, pinchActive = false
  const pinchSpan = (touches: TouchList) => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY)

  function onDown(e: PointerEvent) {
    if (pinchActive) return
    sx = e.clientX; sy = e.clientY; stx = tx.value; sty = ty.value; sType = e.pointerType
    if (scale.value > 1) { dragging.value = true; (e.target as HTMLElement).setPointerCapture(e.pointerId) }
  }
  function onMove(e: PointerEvent) {
    if (!dragging.value || pinchActive) return
    tx.value = stx + e.clientX - sx; ty.value = sty + e.clientY - sy
  }
  function onUp(e?: PointerEvent) {
    if (dragging.value) { dragging.value = false; return }
    if (!e || (sType !== 'touch' && sType !== 'pen')) return
    const dx = e.clientX - sx, dy = e.clientY - sy
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (dx < 0) options.onSwipeNext()
      else options.onSwipePrev()
    }
  }
  function onTouchStart(e: TouchEvent) {
    if (e.touches.length === 2) { pinchDist = pinchSpan(e.touches); pinchActive = true }
  }
  function onTouchMove(e: TouchEvent) {
    if (!pinchActive || e.touches.length !== 2 || !pinchDist) return
    if (!options.pinchInWebtoon && readMode.value === 'webtoon') return
    e.preventDefault()
    const span = pinchSpan(e.touches)
    if (!span) return
    const factor = span / pinchDist
    pinchDist = span
    if (readMode.value === 'webtoon') webtoonScale.value = clampReaderScale(webtoonScale.value * factor)
    else {
      scale.value = clampReaderScale(scale.value * factor)
      if (scale.value === 1) { tx.value = 0; ty.value = 0 }
    }
  }
  function onTouchEnd(e: TouchEvent) {
    if (!pinchActive || e.touches.length >= 2) return
    pinchActive = false; pinchDist = 0
    if (options.pinchInWebtoon && readMode.value === 'webtoon') options.onWebtoonPinchEnd?.()
  }

  watch(
    [readMode, mode, dir, fit, scale, ...(options.pinchInWebtoon ? [webtoonScale] : [])] as Ref[],
    () => options.onUiState({
      readMode: readMode.value, pageMode: mode.value, pageDir: dir.value, fit: fit.value,
      zoom: options.pinchInWebtoon && readMode.value === 'webtoon' ? webtoonScale.value : scale.value,
    }),
    { immediate: true },
  )

  return {
    lib, idx, currentIndex, position, readMode, mode, dir, fit, rotation, spreadOffset,
    scale, webtoonScale, tx, ty, dragging,
    alignDoubleBase, emitProgress, resetZoom, setDir, cycleFit,
    onDown, onMove, onUp, onTouchStart, onTouchMove, onTouchEnd,
  }
}
