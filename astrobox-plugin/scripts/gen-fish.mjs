// 将 fish_music 洛雪音源脚本包装为可由插件调用的函数（构建期转写，运行时不做 eval）。
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const src = await readFile(join(root, 'vendor', 'fish_music.source.js'), 'utf8')
// 关闭脚本自带更新检查，避免插件启动后额外联网/定时任务
const patched = src.replace(',UPDATE_ENABLE=!![],', ',UPDATE_ENABLE=![],')
if (patched === src) throw new Error('未找到 UPDATE_ENABLE 开关，fish_music 脚本版本可能已变化')

const out = `// 自动生成：scripts/gen-fish.mjs，请勿手改\n/* fish_music v1.10.8 · 作者 大鱼吃小鱼 · https://m-api.ceseet.me/ */\nexport function runFishSource(lx) {\n  const prev = globalThis.lx\n  globalThis.lx = lx\n  try {\n${patched}\n  } finally {\n    if (prev === undefined) {\n      try { delete globalThis.lx } catch {}\n    } else {\n      globalThis.lx = prev\n    }\n  }\n}\n`
await writeFile(join(root, 'src', 'fish-script.generated.mjs'), out)
console.log('[gen-fish] src/fish-script.generated.mjs', out.length)
