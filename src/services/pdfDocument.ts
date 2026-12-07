import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

export function openPdfLoadingTask(source: { url: string } | { data: ArrayBuffer }) {
  const base = import.meta.env.BASE_URL
  return pdfjsLib.getDocument({
    ...source,
    wasmUrl: base + 'pdfjs/wasm/',
    cMapUrl: base + 'pdfjs/cmaps/',
    cMapPacked: true,
  })
}
