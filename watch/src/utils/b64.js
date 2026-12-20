/**
 * 纯 JS Base64 解码（输出 Uint8Array）。
 * Vela 没有可靠的 atob/Buffer，这里自带查表实现，避免依赖平台差异。
 */

const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const LOOKUP = new Int16Array(128).fill(-1)
for (let i = 0; i < CHARS.length; i++) LOOKUP[CHARS.charCodeAt(i)] = i

function isSpace(c) {
  return c === 32 || c === 10 || c === 13 || c === 9
}

/**
 * 解码 Base64 字符串为 Uint8Array。
 * 忽略空白字符；非法字符返回 null。
 */
export function decodeBase64(input) {
  if (typeof input !== 'string' || input.length === 0) return new Uint8Array(0)

  // 先统计有效字符数（忽略空白与补位），算输出长度
  let cleanLen = 0
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i)
    if (c === 61) break
    if (isSpace(c)) continue
    cleanLen++
  }
  const rest = cleanLen & 3
  if (rest === 1) return null
  const outLen = (cleanLen >> 2) * 3 + (rest === 2 ? 1 : rest === 3 ? 2 : 0)
  const out = new Uint8Array(outLen)

  let p = 0
  let o = 0
  while (p < input.length && o < outLen) {
    const vals = []
    while (vals.length < 4 && p < input.length) {
      const c = input.charCodeAt(p++)
      if (c === 61) break // '='
      if (isSpace(c)) continue
      if (c >= 128) return null
      const v = LOOKUP[c]
      if (v < 0) return null
      vals.push(v)
    }
    if (vals.length === 0) break
    if (vals.length === 1) return null
    out[o++] = (vals[0] << 2) | (vals[1] >> 4)
    if (vals.length >= 3) out[o++] = ((vals[1] & 15) << 4) | (vals[2] >> 2)
    if (vals.length === 4) out[o++] = ((vals[2] & 3) << 6) | vals[3]
  }
  return o === outLen ? out : out.slice(0, o)
}