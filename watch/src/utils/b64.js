/**
 * 纯 JS Base64 解码（输出 Uint8Array）。
 * Vela 没有可靠的 atob/Buffer，这里自带查表实现，避免依赖平台差异。
 */

const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const LOOKUP = new Int16Array(128).fill(-1)
for (let i = 0; i < CHARS.length; i++) LOOKUP[CHARS.charCodeAt(i)] = i

/**
 * 解码 Base64 字符串为 Uint8Array。
 * 忽略空白字符；非法字符返回 null。
 *
 * 性能：按块接收时这里是 Vela 上唯一的大块纯 JS 计算（每块 27KB 字符串），
 * 所以走「逐字符累加进 32 位整数、攒满 8 位吐一个字节」的单循环，零临时对象分配；
 * 旧写法每 4 个字符 push 一个 4 元素小数组，一块要建 6800 个小数组，GC 压力很大。
 */
export function decodeBase64(input) {
  if (typeof input !== 'string' || input.length === 0) return new Uint8Array(0)
  const n = input.length

  // 先数有效字符（忽略空白，遇 '=' 截止），算输出长度
  let valid = 0
  for (let i = 0; i < n; i++) {
    const c = input.charCodeAt(i)
    if (c === 61) break
    if (c === 32 || c === 10 || c === 13 || c === 9) continue
    if (c >= 128) return null
    if (LOOKUP[c] < 0) return null
    valid++
  }
  const rem = valid & 3
  if (rem === 1) return null
  const outLen = (valid >> 2) * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0)
  const out = new Uint8Array(outLen)

  let acc = 0
  let bits = 0
  let o = 0
  for (let i = 0; i < n; i++) {
    const c = input.charCodeAt(i)
    if (c === 61) break
    if (c === 32 || c === 10 || c === 13 || c === 9) continue
    if (c >= 128) return null
    const v = LOOKUP[c]
    if (v < 0) return null
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[o++] = (acc >> bits) & 255
    }
  }
  return o === outLen ? out : out.slice(0, o)
}
/**
 * 解码到已有缓冲区：把 base64 解出的字节直接从 out 的 offset 开始写。
 * 返回写入的字节数；非法输入返回 -1（此时 out 内容不可用）。
 * 用它可以省掉「每块新建一个 Uint8Array 再由上层再拼一次」的双份拷贝。
 */
export function decodeBase64Into(input, out, offset) {
  if (typeof input !== 'string' || input.length === 0) return 0
  const base = offset || 0
  const n = input.length
  let acc = 0
  let bits = 0
  let o = base
  const cap = out.length
  for (let i = 0; i < n; i++) {
    const c = input.charCodeAt(i)
    if (c === 61) break
    if (c === 32 || c === 10 || c === 13 || c === 9) continue
    if (c >= 128) return -1
    const v = LOOKUP[c]
    if (v < 0) return -1
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      if (o >= cap) return -1
      out[o++] = (acc >> bits) & 255
    }
  }
  return o - base
}
