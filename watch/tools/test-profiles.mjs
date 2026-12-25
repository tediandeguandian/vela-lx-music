#!/usr/bin/env node
/** 校验 profiles/*.json：id/标签唯一、屏幕与舞台缩放自洽（全部输出落在屏内）。 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = path.join(ROOT, 'profiles')
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
const ids = new Set()
const tags = new Set()
let fail = 0
let baseline = 0
for (const f of files) {
  const p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
  const die = (msg) => { console.error('FAIL', f, msg); fail++ }
  if (!p.id || p.id + '.json' !== f) die('id 与文件名不一致')
  if (ids.has(p.id)) die('id 重复')
  ids.add(p.id)
  const tag = p.tag || ''
  if (tags.has(tag)) die('tag 重复')
  tags.add(tag)
  if (p.baseline) baseline++
  const { w, h, shape } = p.screen || {}
  if (!(w > 0 && h > 0)) die('screen 尺寸非法')
  if (!['rect', 'circle', 'pill-shaped'].includes(shape)) die('shape 非法')
  const st = p.stage || {}
  if (!(st.scale > 0)) die('stage.scale 非法')
  const left = Number(st.x) || 0
  const top = Number(st.y) || 0
  const right = left + 432 * st.scale
  const bottom = top + 514 * st.scale
  if (left < -0.5 || top < -0.5 || right > w + 0.5 || bottom > h + 0.5) {
    die(`舞台越界: ${left.toFixed(1)},${top.toFixed(1)} → ${right.toFixed(1)},${bottom.toFixed(1)} vs ${w}×${h}`)
  }
  console.log(`OK ${p.id.padEnd(12)} ${w}×${h} ${shape.padEnd(11)} scale=${st.scale} offset=${left},${top} -> ${right.toFixed(0)}×${bottom.toFixed(0)}`)
}
if (baseline !== 1) { console.error('FAIL 必须有且只有一个 baseline profile'); fail++ }
if (fail) process.exit(1)
console.log(`ALL PROFILES PASS (${files.length})`)
