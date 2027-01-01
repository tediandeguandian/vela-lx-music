import { mkdir, rm, stat, readFile, copyFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = new Set(process.argv.slice(2))
const bundleOnly = args.has('--bundle-only')
const doPackage = args.has('--package')

const componentizeEntry = process.env.COMPONENTIZE_JS
  ? resolve(process.env.COMPONENTIZE_JS)
  : resolve(root, '../.build/astrobox-src/ComponentizeJS-025/src/componentize.js')

async function run(cmd, cmdArgs, opts = {}) {
  await new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, cmdArgs, { cwd: root, stdio: 'inherit', ...opts })
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolvePromise() : reject(new Error(`${cmd} exited with ${code}`))))
  })
}

async function bundle() {
  const { build } = await import('esbuild')
  await rm(join(root, 'build'), { recursive: true, force: true })
  await mkdir(join(root, 'build'), { recursive: true })
  const outfile = join(root, 'build', 'backend.mjs')
  await build({
    entryPoints: [join(root, 'src', 'main.mjs')],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    legalComments: 'none',
    external: ['astrobox:*'],
    logLevel: 'info',
    plugins: [{
      name: 'external-fish-source',
      setup(b) {
        // 混淆音源脚本必须原样交给 StarlingMonkey，禁止 esbuild 重写/重排
        //（重写后会触发脚本自校验，导致初始化卡死）。
        b.onResolve({ filter: /fish-script\.generated\.mjs$/ }, () => ({
          path: './fish-script.generated.mjs',
          external: true,
        }))
      },
    }],
  })
  // 未压缩原始脚本直接拷贝到 build/，ComponentizeJS 支持相对路径 ESM 导入
  await copyFile(join(root, 'src', 'fish-script.generated.mjs'), join(root, 'build', 'fish-script.generated.mjs'))
  return outfile
}

async function componentize(backendEntry) {
  const { stat: st } = await import('node:fs/promises')
  try {
    await st(componentizeEntry)
  } catch {
    throw new Error(`找不到 ComponentizeJS：${componentizeEntry}。请设置 COMPONENTIZE_JS 指向支持 async WIT 的 componentize.js`)
  }
  const mod = await import(pathToFileURL(componentizeEntry).href)
  const { component } = await mod.componentize({
    sourcePath: backendEntry,
    witPath: join(root, 'wit'),
    worldName: 'lxworld',
  })
  const out = join(root, 'plugin.wasm')
  await import('node:fs/promises').then((fs) => fs.writeFile(out, component))
  const info = await stat(out)
  console.log(`[componentize] plugin.wasm ${info.size} bytes`)
  return out
}

async function main() {
  const backendEntry = await bundle()
  if (bundleOnly) return
  await componentize(backendEntry)
  if (doPackage) {
    const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
    const out = join(root, 'dist', `lx-music-astrobox-plugin-v${manifest.version}.abp`)
    await mkdir(join(root, 'dist'), { recursive: true })
    await run(process.execPath, [join(root, 'scripts', 'build-web.mjs')])
    const packBin = join(root, 'node_modules', '@astrobox', 'plugin-v5', 'bin', 'astrobox-pack.js')
    await run(process.execPath, [packBin, 'pack', '.', '--out', out])
    const info = await stat(out)
    console.log(`[package] ${out} ${info.size} bytes`)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})