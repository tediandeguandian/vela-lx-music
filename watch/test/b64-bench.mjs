
import { decodeBase64 } from '../src/utils/b64.js'
import { Buffer } from 'node:buffer'

const sizes = [20480, 4096, 1024]
for (const n of sizes) {
  const raw = Buffer.alloc(n)
  for (let i = 0; i < n; i++) raw[i] = (i * 37) & 255
  const b64 = raw.toString('base64')
  // 预热
  for (let i = 0; i < 5; i++) decodeBase64(b64)
  const t0 = process.hrtime.bigint()
  const N = 50
  for (let i = 0; i < N; i++) decodeBase64(b64)
  const t1 = process.hrtime.bigint()
  const per = Number(t1 - t0) / N / 1e6
  const out = decodeBase64(b64)
  let ok = out.length === n
  for (let i = 0; i < n && ok; i++) if (out[i] !== raw[i]) ok = false
  console.log(`${n}B chunk: ${per.toFixed(3)} ms/chunk, 正确=${ok}, 折算吞吐 ${(n / per / 1024 * 1000).toFixed(0)} KB/s`)
}
