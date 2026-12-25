export const files = globalThis.__files || (globalThis.__files = new Map())
export const dirs = globalThis.__dirs || (globalThis.__dirs = new Set(['internal://files/']))
export default {
  mkdir(o) { dirs.add(o.uri); o.success && o.success() },
  get(o) {
    const u = o.uri
    if (files.has(u)) o.success({ uri: u, length: files.get(u).length, type: 'file' })
    else if (dirs.has(u) || u.endsWith('/')) o.success({ uri: u, length: 0, type: 'dir' })
    else o.fail && o.fail('not found', 301)
  },
  access(o) { (files.has(o.uri) || dirs.has(o.uri)) ? o.success() : o.fail() },
  writeArrayBuffer(o) {
    const u = o.uri
    // 故意按「真实固件」的语义建模：只认底层 ArrayBuffer 的长度，传 Uint8Array 视图
    //（new Uint8Array(buf.buffer, 0, off)）会把整个底层缓冲区写进去。
    // 这条以前写成 byteLength，把「写盘长度 4 倍膨胀」的真实 bug 掩盖掉了。
    const b = Buffer.from(o.buffer.buffer)
    if (o.append) {
      const cur = files.get(u) || Buffer.alloc(0)
      files.set(u, Buffer.concat([cur, b]))
    } else if (typeof o.position === 'number') {
      // 定位写：不截断，写到哪算哪（固件没有 truncate）
      const cur = files.get(u) || Buffer.alloc(0)
      const need = Math.max(cur.length, o.position + b.length)
      const out = Buffer.alloc(need)
      cur.copy(out, 0, 0, cur.length)
      b.copy(out, o.position)
      files.set(u, out)
    } else files.set(u, Buffer.from(b))
    o.success && o.success()
  },
  writeText(o) { files.set(o.uri, Buffer.from(o.text, 'utf8')); o.success && o.success() },
  readText(o) { files.has(o.uri) ? o.success({ text: files.get(o.uri).toString('utf8') }) : o.fail && o.fail() },
  delete(o) { files.delete(o.uri); o.success && o.success() },
  list(o) { o.success({ fileList: [] }) }
}
