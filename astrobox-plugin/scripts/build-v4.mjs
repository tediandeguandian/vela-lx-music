import { mkdir, rm, stat, writeFile, copyFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const componentizeEntry = process.env.COMPONENTIZE_JS
  ? resolve(process.env.COMPONENTIZE_JS)
  : resolve(root, '../.build/astrobox-src/ComponentizeJS-025/src/componentize.js')

async function run(cmd, cmdArgs, opts = {}) {
  await new Promise((res, rej) => {
    const c = spawn(cmd, cmdArgs, { cwd: root, stdio: 'inherit', ...opts })
    c.on('error', rej)
    c.on('exit', (code) => (code === 0 ? res() : rej(new Error(`${cmd} exited ${code}`))))
  })
}

const { build } = await import('esbuild')
await rm(join(root, 'build-v4'), { recursive: true, force: true })
await mkdir(join(root, 'build-v4'), { recursive: true })
const outfile = join(root, 'build-v4', 'backend-v4.mjs')
await build({
  entryPoints: [join(root, 'src', 'entry-v4.mjs')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  legalComments: 'none',
  alias: {
    'astrobox:psys-web-v5/register': join(root, 'src', 'v4-shim', 'register.mjs'),
    'astrobox:psys-web-v5/host': join(root, 'src', 'v4-shim', 'host.mjs'),
  },
  external: ['astrobox:psys-host-v4/*', 'astrobox:psys-plugin-v4/*'],
  logLevel: 'info',
})

const mod = await import(pathToFileURL(componentizeEntry).href)
const { component } = await mod.componentize({
  sourcePath: outfile,
  witPath: join(root, 'wit-api4'),
  worldName: 'lxworld4',
})
await writeFile(join(root, 'plugin-v4.wasm'), component)
console.log(`[componentize-v4] plugin-v4.wasm ${(await stat(join(root, 'plugin-v4.wasm'))).size} bytes`)

// 组装 API Level 4 的 .abp（清单 api_level=4，不带 v5 web_entry）
const stage = join(root, 'build-v4', 'stage')
await mkdir(stage, { recursive: true })
const manifest = JSON.parse((await import('node:fs/promises').then((m) => m.readFile(join(root, 'manifest.json'), 'utf8'))))
manifest.api_level = 4
manifest.version = '0.1.2'
manifest.wasi_version = 2
manifest.entry = 'plugin.wasm'
delete manifest.web_entry
delete manifest.additional_files
if (manifest.runtime) delete manifest.runtime
await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2))
await copyFile(join(root, 'icon.png'), join(stage, 'icon.png'))
await copyFile(join(root, 'plugin-v4.wasm'), join(stage, 'plugin.wasm'))
await rm(join(root, 'dist', 'lx-music-astrobox-plugin-v0.1.2-api4.abp'), { force: true })
await run('zip', ['-q', '-r', '-X', join(root, 'dist', 'lx-music-astrobox-plugin-v0.1.2-api4.abp'), '.'], { cwd: stage })
console.log('[package-v4]', join(root, 'dist', 'lx-music-astrobox-plugin-v0.1.2-api4.abp'), (await stat(join(root, 'dist', 'lx-music-astrobox-plugin-v0.1.2-api4.abp'))).size, 'bytes')
