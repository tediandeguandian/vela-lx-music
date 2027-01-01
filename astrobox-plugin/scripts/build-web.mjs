// 构建兼容性更好的 Web 面板：esbuild 打包为 IIFE（非 ES module），target es2017，
// 内联进单个 HTML，避免旧版 Android WebView 对 module/新语法支持不全导致整个脚本不执行。
import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const htmlPath = join(root, 'web', 'index.html')
const outHtml = join(root, 'web', 'panel.html')

const result = await build({
  entryPoints: [join(root, 'web', 'main.js')],
  bundle: true,
  format: 'iife',
  target: 'es2017',
  platform: 'browser',
  charset: 'utf8',
  legalComments: 'none',
  write: false,
  logLevel: 'warning',
})
const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
let html = await readFile(htmlPath, 'utf8')
const css = await readFile(join(root, 'web', 'style.css'), 'utf8').catch(() => '')
if (css) {
  const linkRe = /<link\s+rel="stylesheet"\s+href="\.\/style\.css"[^>]*>/
  if (linkRe.test(html)) html = html.replace(linkRe, `<style>\n${css}\n</style>`)
  else html = html.replace('</head>', `<style>\n${css}\n</style>\n</head>`)
}
const tagRe = /<script\s+type="module"[^>]*src="\.\/main\.js"[^>]*><\/script>/
if (!tagRe.test(html)) throw new Error('web/index.html 中找不到 ./main.js 的 module script 标签')
html = html.replace(tagRe, `<script>\n${js}\n</script>`)
html = html.replace('</title>', '</title>\n  <meta name="lx-plugin-build" content="classic-iife-es2017">')
const iconBytes = await readFile(join(root, 'icon.png')).catch(() => null)
if (iconBytes) {
  const dataUrl = 'data:image/png;base64,' + iconBytes.toString('base64')
  html = html.replace('<img id="pluginLogo" class="logo-img" alt="LX Music 伴侣">', `<img id="pluginLogo" class="logo-img" alt="LX Music 伴侣" src="${dataUrl}">`)
}
await writeFile(outHtml, html)
console.log(`[web] built ${outHtml} (${html.length} chars, classic script)`)
