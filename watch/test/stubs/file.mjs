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
    const b = Buffer.from(o.buffer.buffer, o.buffer.byteOffset, o.buffer.byteLength)
    if (o.append) {
      const cur = files.get(u) || Buffer.alloc(0)
      files.set(u, Buffer.concat([cur, b]))
    } else files.set(u, Buffer.from(b))
    o.success && o.success()
  },
  writeText(o) { files.set(o.uri, Buffer.from(o.text, 'utf8')); o.success && o.success() },
  readText(o) { files.has(o.uri) ? o.success({ text: files.get(o.uri).toString('utf8') }) : o.fail && o.fail() },
  delete(o) { files.delete(o.uri); o.success && o.success() },
  list(o) { o.success({ fileList: [] }) }
}
