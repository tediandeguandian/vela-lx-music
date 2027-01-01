// 用封面生成手表歌词页的模糊背景（108x128 JPEG Base64）
// 与手机端 WatchBridgeModule.buildCover 的做法对齐：8x8 极小图拉伸 + 两次模糊 + 50% 压暗 + 高质量压缩
import jpeg from 'jpeg-js'
import { fetchAny } from './fetch-compat.mjs'

// StarlingMonkey 没有 Node 的 Buffer；jpeg-js 内部只在 decode/encode 时才用
if (typeof globalThis.Buffer === 'undefined') {
  globalThis.Buffer = {
    from: (x) => (x instanceof Uint8Array ? x : new Uint8Array(x)),
    alloc: (n) => new Uint8Array(n),
  }
}

const OUT_W = 108
const OUT_H = 128
const TMP_W = 8
const TMP_H = 8

function base64(u8) {
  const T = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  const n = u8.length
  for (let i = 0; i < n; i += 3) {
    const a = u8[i], b = i + 1 < n ? u8[i + 1] : 0, c = i + 2 < n ? u8[i + 2] : 0
    out += T[a >> 2] + T[((a & 3) << 4) | (b >> 4)]
    out += i + 1 < n ? T[((b & 15) << 2) | (c >> 6)] : '='
    out += i + 2 < n ? T[c & 63] : '='
  }
  return out
}

/** 取封面图并生成 108x128 模糊背景；失败返回空串（不抛错） */
export async function makeBlurBg(picUrl) {
  if (!picUrl) return ''
  try {
    let u = String(picUrl).replace(/^http:\/\//i, 'https://')
    // 网易云 / 酷我图床支持缩略参数，减小组件内解码内存
    if (/music\.126\.net/.test(u)) u += (u.includes('?') ? '&' : '?') + 'param=108y128'
    else if (/kuwo\.cn/.test(u)) u += (u.includes('?') ? '&' : '?') + 'param=108y128'
    const resp = await fetchAny(u, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://music.163.com/' } })
    if (!resp.ok) return ''
    const raw = new Uint8Array(await resp.arrayBuffer())
    if (raw.length < 64) return ''
    const img = jpeg.decode(raw, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 64 })
    if (!img.width || !img.height) return ''

    // 1) 中心裁成正方形，再缩到 8x8 求平均色
    const side = Math.min(img.width, img.height)
    const ox = (img.width - side) >> 1
    const oy = (img.height - side) >> 1
    const small = new Uint8Array(TMP_W * TMP_H * 4)
    const cell = side / TMP_W
    for (let y = 0; y < TMP_H; y++) {
      for (let x = 0; x < TMP_W; x++) {
        let r = 0, g = 0, b = 0, cnt = 0
        const sx0 = Math.floor(ox + x * cell), sx1 = Math.max(sx0 + 1, Math.floor(ox + (x + 1) * cell))
        const sy0 = Math.floor(oy + y * cell), sy1 = Math.max(sy0 + 1, Math.floor(oy + (y + 1) * cell))
        for (let sy = sy0; sy < sy1 && sy < oy + side; sy += 2) {
          for (let sx = sx0; sx < sx1 && sx < ox + side; sx += 2) {
            const i = (sy * img.width + sx) * 4
            r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; cnt++
          }
        }
        const o = (y * TMP_W + x) * 4
        small[o] = cnt ? r / cnt : 0; small[o + 1] = cnt ? g / cnt : 0; small[o + 2] = cnt ? b / cnt : 0; small[o + 3] = 255
      }
    }

    // 2) 双线性拉伸到 108x128
    const w = OUT_W, h = OUT_H
    const data = new Uint8Array(w * h * 4)
    for (let y = 0; y < h; y++) {
      const fy = (y + 0.5) * TMP_H / h - 0.5
      const y0 = Math.max(0, Math.floor(fy)), y1 = Math.min(TMP_H - 1, y0 + 1), ty = Math.max(0, fy - y0)
      for (let x = 0; x < w; x++) {
        const fx = (x + 0.5) * TMP_W / w - 0.5
        const x0 = Math.max(0, Math.floor(fx)), x1 = Math.min(TMP_W - 1, x0 + 1), tx = Math.max(0, fx - x0)
        const i00 = (y0 * TMP_W + x0) * 4, i10 = (y0 * TMP_W + x1) * 4
        const i01 = (y1 * TMP_W + x0) * 4, i11 = (y1 * TMP_W + x1) * 4
        const o = (y * w + x) * 4
        for (let c = 0; c < 3; c++) {
          const top = small[i00 + c] * (1 - tx) + small[i10 + c] * tx
          const bot = small[i01 + c] * (1 - tx) + small[i11 + c] * tx
          data[o + c] = Math.round(top * (1 - ty) + bot * ty)
        }
        data[o + 3] = 255
      }
    }

    // 3) 两次盒式模糊（半径 4，窗口 9，可分离）
    const R = 4
    for (let pass = 0; pass < 2; pass++) {
      const tmp = new Uint8Array(data.length)
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0, cnt = 0
        for (let k = -R; k <= R; k++) {
          const xx = Math.min(w - 1, Math.max(0, x + k)); const i = (y * w + xx) * 4
          r += data[i]; g += data[i + 1]; b += data[i + 2]; cnt++
        }
        const o = (y * w + x) * 4; tmp[o] = r / cnt; tmp[o + 1] = g / cnt; tmp[o + 2] = b / cnt; tmp[o + 3] = 255
      }
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0, cnt = 0
        for (let k = -R; k <= R; k++) {
          const yy = Math.min(h - 1, Math.max(0, y + k)); const i = (yy * w + x) * 4
          r += tmp[i]; g += tmp[i + 1]; b += tmp[i + 2]; cnt++
        }
        const o = (y * w + x) * 4; data[o] = r / cnt; data[o + 1] = g / cnt; data[o + 2] = b / cnt; data[o + 3] = 255
      }
    }

    // 4) 压暗 50%（0x80000000 overlay）
    for (let i = 0; i < data.length; i += 4) {
      data[i] >>= 1; data[i + 1] >>= 1; data[i + 2] >>= 1
    }

    const jpg = jpeg.encode({ data, width: w, height: h }, 60).data
    return base64(jpg)
  } catch (e) {
    return ''
  }
}
