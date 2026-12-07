// 带阈值的非锐化掩码 (Unsharp Mask, USM) —— 纯计算核心(无 DOM 依赖, 可被 Web Worker 复用)
//
// 算法思想借鉴自 Avisynth 插件包中的 warpsharp(UnsharpMask) 与 MangaMeeya(USM锐化):
//   1. 用模糊版本近似"低频" —— blur = 对原图做 Box 模糊 (半径 radius)
//   2. 高频细节 = 原图 - blur
//   3. 阈值门控: 仅当 |高频| > threshold 时才把细节加回 (strength 倍)
//      —— 平坦区 / 弱噪点被放过, 只锐化真正的边缘, 避免线稿产生光晕、不放大扫描噪点
//
// 与之前"全频拉普拉斯卷积"的区别: 卷积对平坦区也一律加强, 会放大噪点;
// USM + 阈值只强化强边缘, 更适合漫画/扫描页。
//
// 性能: Box 模糊用**可分离一维前缀和**(先横后纵)实现, O(n) 时间,
//   且仅用 O(w)+O(h) 的 1D 前缀暂存(整数累加), 相比旧版"二维积分图"
//   (w+1)*(h+1)*4 的 Float 数组, 临时内存约下降 3~4 倍, 同时更快。

export interface SharpenOptions {
  /** 模糊半径(px), 越大越平滑、细节越少。漫画线稿建议 1 */
  radius: number
  /** 锐化强度(细节加回倍数), 通常 0.5–3 */
  strength: number
  /** 阈值(0–255): 低于该对比度的区域不锐化, 用于抑制噪点/平坦区 */
  threshold: number
}

/**
 * 3-channel (RGB) cache-friendly sliding-window box blur + fused USM.
 * Skips the unused alpha channel and eliminates 2 full-frame allocations & vertical column striding.
 */
export function unsharpMask(data: ImageData, opts: SharpenOptions): ImageData {
  const { width: w, height: h, data: px } = data
  if (w <= 0 || h <= 0) return new ImageData(new Uint8ClampedArray(px.length), w, h)
  const r = Math.max(1, Math.round(opts.radius))
  const T = Math.max(0, opts.threshold)
  const S = Math.max(0, opts.strength)
  const stride = w * 4
  // Horizontal box blur stored as packed RGB (3 bytes/px -> 25% smaller L2/L3 footprint)
  const tmpR = new Uint8Array(w * h)
  const tmpG = new Uint8Array(w * h)
  const tmpB = new Uint8Array(w * h)

  for (let y = 0; y < h; y++) {
    const rowRgba = y * stride
    const rowOut = y * w
    let sumR = 0, sumG = 0, sumB = 0
    const initEnd = Math.min(w - 1, r)
    for (let x = 0; x <= initEnd; x++) {
      const p = rowRgba + x * 4
      sumR += px[p]!
      sumG += px[p + 1]!
      sumB += px[p + 2]!
    }
    for (let x = 0; x < w; x++) {
      const x0 = x - r
      const x1 = x + r
      if (x0 > 0) {
        const pOut = rowRgba + (x0 - 1) * 4
        sumR -= px[pOut]!
        sumG -= px[pOut + 1]!
        sumB -= px[pOut + 2]!
      }
      if (x > 0 && x1 < w) {
        const pIn = rowRgba + x1 * 4
        sumR += px[pIn]!
        sumG += px[pIn + 1]!
        sumB += px[pIn + 2]!
      }
      const win = (Math.min(w - 1, x1) - Math.max(0, x0) + 1)
      const inv = 1 / win
      const dst = rowOut + x
      tmpR[dst] = (sumR * inv) | 0
      tmpG[dst] = (sumG * inv) | 0
      tmpB[dst] = (sumB * inv) | 0
    }
  }

  // Vertical sliding-window pass in row-major order + fused USM output
  const out = new Uint8ClampedArray(px.length)
  const colR = new Int32Array(w)
  const colG = new Int32Array(w)
  const colB = new Int32Array(w)
  const initRows = Math.min(h - 1, r)
  for (let y = 0; y <= initRows; y++) {
    const base = y * w
    for (let x = 0; x < w; x++) {
      colR[x] += tmpR[base + x]!
      colG[x] += tmpG[base + x]!
      colB[x] += tmpB[base + x]!
    }
  }

  for (let y = 0; y < h; y++) {
    const y0 = y - r
    const y1 = y + r
    if (y0 > 0) {
      const baseOut = (y0 - 1) * w
      for (let x = 0; x < w; x++) {
        colR[x] -= tmpR[baseOut + x]!
        colG[x] -= tmpG[baseOut + x]!
        colB[x] -= tmpB[baseOut + x]!
      }
    }
    if (y > 0 && y1 < h) {
      const baseIn = y1 * w
      for (let x = 0; x < w; x++) {
        colR[x] += tmpR[baseIn + x]!
        colG[x] += tmpG[baseIn + x]!
        colB[x] += tmpB[baseIn + x]!
      }
    }
    const win = Math.min(h - 1, y1) - Math.max(0, y0) + 1
    const inv = 1 / win
    const rowRgba = y * stride
    for (let x = 0; x < w; x++) {
      const p = rowRgba + x * 4
      const a = px[p + 3]!
      if (a === 0) {
        out[p] = px[p]!
        out[p + 1] = px[p + 1]!
        out[p + 2] = px[p + 2]!
        out[p + 3] = 0
        continue
      }
      const r0 = px[p]!
      const g0 = px[p + 1]!
      const b0 = px[p + 2]!
      const dr = r0 - ((colR[x]! * inv) | 0)
      const dg = g0 - ((colG[x]! * inv) | 0)
      const db = b0 - ((colB[x]! * inv) | 0)
      out[p] = (dr > T || dr < -T) ? r0 + dr * S : r0
      out[p + 1] = (dg > T || dg < -T) ? g0 + dg * S : g0
      out[p + 2] = (db > T || db < -T) ? b0 + db * S : b0
      out[p + 3] = a
    }
  }
  return new ImageData(out, w, h)
}
