#!/usr/bin/env node
/**
 * 按设备 profile 批量构建多个 rpk（同包名，不同文件名机型段；参考 MiBandBox 的构建期物化方式）。
 * 每个 profile 在独立临时目录里构建，不污染主源码树。
 *
 * 用法：
 *   node tools/build-profiles.mjs --all
 *   node tools/build-profiles.mjs --profile rw432
 *   node tools/build-profiles.mjs --list
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ROOT, listProfiles, loadProfile, materializeProfile } from './apply-profile.mjs'

const OUT_ROOT = path.resolve(ROOT, '..', '.build', 'watch-profiles')
const DIST = path.join(ROOT, 'dist')

function sh(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, PATH: `${path.join(ROOT, 'node_modules', '.bin')}:${process.env.PATH || ''}` } })
  if (r.status !== 0) {
    console.error(r.stdout || '')
    console.error(r.stderr || '')
    throw new Error(`${cmd} ${args.join(' ')} 失败 (exit ${r.status})`)
  }
  return (r.stdout || '') + (r.stderr || '')
}
function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function buildOne(profile) {
  const tmp = path.join(OUT_ROOT, profile.id)
  console.log(`\n=== ${profile.id} (${profile.screen.w}x${profile.screen.h} ${profile.screen.shape}) ${profile.label} ===`)
  materializeProfile(profile.id, tmp)
  const out = sh('aiot', ['release', '--enable-jsc'], tmp)
  const ver = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8')).version
  const raw = path.join(tmp, 'dist', `com.tddgd.velalxmusic.release.${ver}.rpk`)
  if (!fs.existsSync(raw)) throw new Error(`未找到产物 ${raw}\n${out.slice(-1200)}`)
  const name = profile.tag
    ? `com.tddgd.velalxmusic.${profile.tag}.release.${ver}.rpk`
    : `com.tddgd.velalxmusic.release.${ver}.rpk`
  fs.mkdirSync(DIST, { recursive: true })
  const dest = path.join(DIST, name)
  fs.copyFileSync(raw, dest)
  const rec = {
    profile: profile.id, label: profile.label, tag: profile.tag || '', screen: profile.screen,
    stage: profile.stage, file: dest, size: fs.statSync(dest).size, sha256: sha256(dest), version: ver
  }
  console.log(`OK ${name}  ${rec.size} B  sha256=${rec.sha256}`)
  return rec
}

const args = process.argv.slice(2)
if (args[0] === '--list') {
  for (const p of listProfiles()) console.log(`${p.id}\t${p.tag || '-'}\t${p.screen.w}x${p.screen.h}\t${p.label}`)
  process.exit(0)
}
let targets = []
if (args[0] === '--all') targets = listProfiles()
else if (args[0] === '--profile' && args[1]) targets = [loadProfile(args[1])]
else {
  console.error('用法: node tools/build-profiles.mjs --all | --profile <id> | --list')
  process.exit(1)
}
fs.mkdirSync(OUT_ROOT, { recursive: true })
const results = []
for (const p of targets) results.push(buildOne(p))
const summaryFile = path.join(OUT_ROOT, 'build-summary.json')
fs.writeFileSync(summaryFile, JSON.stringify({ built_at: new Date().toISOString(), results }, null, 2) + '\n')
console.log(`\nALL BUILT (${results.length}) summary=${summaryFile}`)
