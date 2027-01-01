#!/usr/bin/env node
/** 校验 profiles/*.json：id/标签唯一、屏幕与舞台缩放自洽（全部输出落在屏内）。 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeLayout } from './apply-profile.mjs'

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
  const L = computeLayout(p)
  const canvasH = L.canvasH
  const right = left + 432 * st.scale
  const bottom = top + canvasH * st.scale
  // 水平必须居中；高度必须铺满（窄屏允许左右对称裁切设计画布，不再整页缩在中间）
  if (Math.abs((left + right) / 2 - w / 2) > 0.6) die(`舞台未水平居中: ${left.toFixed(1)}..${right.toFixed(1)} vs ${w}`)
  if (bottom > h + 0.6 || bottom < h - 1) die(`舞台未按屏高铺满: bottom=${bottom.toFixed(1)} vs ${h}`)
  if (top < -0.5) die(`舞台顶部越界: ${top}`)
  if (L.narrow && L.cw < 180) die(`窄屏内容宽过小: ${L.cw}`)
  const ct = p.controls
  if (ct) {
    const sideH = Number(ct.sideH) || 0
    if (!(ct.ring >= 40 && ct.sideIcon > 0 && ct.botIcon > 0)) die('controls 尺寸缺字段')
    if (L.ctrlTop + sideH > ct.bottomTop) die(`控制键与底部三键重叠: ctrl bottom ${L.ctrlTop + sideH} > ${ct.bottomTop}`)
    if (ct.bottomTop + ct.bottomH > canvasH) die(`底部三键超出 ${canvasH} 画布: ${ct.bottomTop + ct.bottomH}`)
    if (L.circle && !L.narrow) {
      // 圆屏：整块 432×432 画布必须 1:1 铺满屏幕（宽、高同比例），不允许再留黑边
      if (Math.abs(left) > 0.01 || Math.abs(top) > 0.01) die(`圆屏舞台必须铺满原点: x=${left} y=${top}`)
      if (Math.abs(st.scale * 432 - w) > 0.5 || Math.abs(st.scale * 432 - h) > 0.5) die(`圆屏舞台未铺满屏幕: ${st.scale}×432 vs ${w}×${h}`)
    }
    if (ct.ring * st.scale < 44) die(`播放环物理尺寸过小: ${(ct.ring * st.scale).toFixed(1)}px`)
    if (ct.botIcon * st.scale < 32) die(`底部图标物理尺寸过小: ${(ct.botIcon * st.scale).toFixed(1)}px`)
    if (L.narrow) {
      const gap = Math.min(Number(ct.sideGap) || 6, Math.max(2, Math.floor((L.cw - ct.ring - 2 * ct.sideW) / 4)))
      const rowW = ct.ring + 2 * ct.sideW + 4 * gap
      if (rowW > L.cw + 0.5) die(`控制键超出窄屏内容宽: ${rowW} > ${L.cw}`)
    }
  }
  console.log(`OK ${p.id.padEnd(12)} ${w}×${h} ${shape.padEnd(11)} scale=${st.scale} x=${left} cw=${L.cw} narrow=${L.narrow} -> ${right.toFixed(0)}×${bottom.toFixed(0)}`)
}
if (baseline !== 1) { console.error('FAIL 必须有且只有一个 baseline profile'); fail++ }
if (fail) process.exit(1)
console.log(`ALL PROFILES PASS (${files.length})`)
