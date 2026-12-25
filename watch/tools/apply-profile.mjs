#!/usr/bin/env node
/**
 * 构建期物化一个设备 profile 到独立目录（参考 MiBandBox 的「源码基线 + profile 物化」做法）。
 * 包名保持不变；不修改主仓库源码树；只把该机型的 .stage 缩放/偏移、manifest 覆盖与文件替换对写进临时树。
 *
 * 用法：
 *   node tools/apply-profile.mjs <profileId> <outDir>
 *   node tools/apply-profile.mjs --list
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function loadProfile(id) {
  const f = path.join(ROOT, 'profiles', id + '.json')
  if (!fs.existsSync(f)) throw new Error('profile 不存在: ' + id)
  return JSON.parse(fs.readFileSync(f, 'utf8'))
}

export function listProfiles() {
  return fs.readdirSync(path.join(ROOT, 'profiles'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => loadProfile(f.replace(/\.json$/, '')))
    .sort((a, b) => a.id.localeCompare(b.id))
}

const COPY = ['src', 'package.json', 'README.md', 'THIRD_PARTY_NOTICES.md']

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const a = path.join(src, e.name)
    const b = path.join(dst, e.name)
    if (e.isDirectory()) copyDir(a, b)
    else if (e.isFile()) fs.copyFileSync(a, b)
  }
}

/** 把 profile 的 CSS 舞台覆盖追加到 home.ux 现有 <style> 末尾（不新增 style 块，避免编译器限制） */
export function injectHomeCss(homePath, profile) {
  const st = profile.stage || {}
  const s = Number(st.scale) || 1
  const x = Number(st.x) || 0
  const y = Number(st.y) || 0
  const w = profile.screen.w
  const h = profile.screen.h
  const css = `\n/* lx-profile: ${profile.id} ${profile.screen.w}x${profile.screen.h} scale=${s} offset=${x},${y} */\n.page { width: ${w}px; height: ${h}px; }\n.stage { left: ${x}px; top: ${y}px; transform: scale(${s}); }\n`
  let text = fs.readFileSync(homePath, 'utf8')
  const idx = text.lastIndexOf('</style>')
  if (idx < 0) throw new Error('home.ux 找不到 </style>')
  text = text.slice(0, idx) + css + text.slice(idx)
  fs.writeFileSync(homePath, text)
}

export function writeLayoutJs(outDir, profile) {
  const st = profile.stage || {}
  const body = `/**
 * 设备 profile 布局常量 —— 由 tools/apply-profile.mjs 按 profiles/${profile.id}.json 生成，勿手改。
 * 源码基线为 rw432（432×514）；其余机型在构建副本里生成各自的常量。
 */
export const PROFILE = ${JSON.stringify(profile.id)}
export const SCREEN = ${JSON.stringify(profile.screen)}
export const STAGE = ${JSON.stringify({ scale: Number(st.scale) || 1, x: Number(st.x) || 0, y: Number(st.y) || 0 })}
`
  const f = path.join(outDir, 'src', 'common', 'layout.js')
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, body)
}

/** profile.files = { "src/xxx.ux": [[find, replace], ...] }，逐文件精确替换（未来做机型专属微调时用） */
function applyFilePairs(outDir, profile) {
  const files = profile.files || {}
  for (const [rel, pairs] of Object.entries(files)) {
    const f = path.join(outDir, rel)
    if (!fs.existsSync(f)) throw new Error(`profile ${profile.id} 替换目标不存在: ${rel}`)
    let text = fs.readFileSync(f, 'utf8')
    for (const pair of pairs) {
      const [find, rep] = pair
      if (!text.includes(find)) throw new Error(`profile ${profile.id} 在 ${rel} 找不到替换原文: ${find.slice(0, 60)}`)
      text = text.split(find).join(rep)
    }
    fs.writeFileSync(f, text)
  }
}

function applyManifest(outDir, profile) {
  const mf = path.join(outDir, 'src', 'manifest.json')
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'))
  for (const [k, v] of Object.entries(profile.manifest || {})) m[k] = v
  fs.writeFileSync(mf, JSON.stringify(m, null, 2) + '\n')
}

/** 物化 profile 到 outDir；node_modules 用软链，sign 必须拷贝（软链会让签名证书路径解析失败） */
export function materializeProfile(id, outDir) {
  const profile = loadProfile(id)
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })
  for (const rel of COPY) {
    const src = path.join(ROOT, rel)
    if (!fs.existsSync(src)) continue
    const st = fs.statSync(src)
    if (st.isDirectory()) copyDir(src, path.join(outDir, rel))
    else fs.copyFileSync(src, path.join(outDir, rel))
  }
  const nm = path.join(outDir, 'node_modules')
  const srcNm = path.join(ROOT, 'node_modules')
  if (fs.existsSync(srcNm)) fs.symlinkSync(srcNm, nm, 'dir')
  const signSrc = path.join(ROOT, 'sign')
  if (fs.existsSync(signSrc)) copyDir(signSrc, path.join(outDir, 'sign'))
  applyFilePairs(outDir, profile)
  applyManifest(outDir, profile)
  writeLayoutJs(outDir, profile)
  injectHomeCss(path.join(outDir, 'src', 'pages', 'home', 'home.ux'), profile)
  return profile
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args[0] === '--list') {
    for (const p of listProfiles()) console.log(`${p.id}\t${p.tag || '-'}\t${p.screen.w}x${p.screen.h}\t${p.label}`)
  } else if (args.length >= 2) {
    const p = materializeProfile(args[0], path.resolve(args[1]))
    console.log(`materialized ${p.id} -> ${path.resolve(args[1])}`)
  } else {
    console.error('用法: node tools/apply-profile.mjs <profileId> <outDir> | --list')
    process.exit(1)
  }
}
