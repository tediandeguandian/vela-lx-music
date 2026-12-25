/**
 * CRC32（IEEE 802.3，和 zlib/java.util.zip.CRC32 同多项式 0xEDB88320）。
 *
 * 用途：手机端在 song 头里带上整首文件的 sig，传完再比对「实际传输区间」的 crc，
 * 任何丢块/重块/错位都会在落库前被抓住，坏文件不会进歌单。
 *
 * 表驱动、逐块增量，20KB 一块约 1ms，摊在收包上可以忽略。
 */
let TABLE = null

function table() {
  if (TABLE) return TABLE
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c
  }
  TABLE = t
  return t
}

/** 起始值用 0xFFFFFFFF，最后用 crc32Final 取反才是结果 */
export const CRC_INIT = 0xFFFFFFFF | 0

export function crc32Update(crc, bytes, start, len) {
  const t = table()
  let c = crc | 0
  const from = start || 0
  const to = from + (len === undefined ? bytes.length - from : len)
  for (let i = from; i < to; i++) {
    c = t[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8)
  }
  return c | 0
}

export function crc32Final(crc) {
  return ((crc ^ 0xFFFFFFFF) >>> 0)
}
