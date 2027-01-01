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

/**
 * 圆屏手表布局参数（432×432 方形设计画布，设计坐标 = 物理像素 / stage.scale）。
 * 圆屏机型不再沿用方屏 432×514 画布再等比缩小（那样左右各空出 ~8% 的黑边），而是画布本身铺满整块圆屏：
 *   stage.scale = 屏宽 / 432，画布 432×432，圆心 (216, 216)、半径 216。
 * 所有圆屏机型（466×466 / 480×480）设计坐标完全一致，物理尺寸只由 stage.scale 换算。
 * 参数均按圆内安全区校验过（弦宽）：顶部 header / 底部三键 / 键盘四排都不越出圆边。
 */
export const CIRCLE_CFG = {
  colW: 316, contentTop: 100, contentBottom: 356, listBottom: 372,
  player: {
    headerTop: 30, headerW: 220, cover: 140, coverTop: 110, barTop: 254,
    ctrlTop: 282, ring: 80, ringBorder: 4, sideW: 76, sideH: 80, sideIcon: 50, sideGap: 12, play: 34,
    bottomTop: 362, bottomH: 44, botW: 72, botH: 44, botIcon: 38, botGap: 7,
    lyricHeadTop: 44, lyricTop: 100, lyricH: 146
  },
  ime: {
    rootH: 292, kbW: 408, barTop: 20, ctlH: 44,
    keyH: 48, keyW: 40, keyFs: 23, rowTop: [66, 118, 170], spaceTop: 222, spaceH: 46,
    spaceW: 118, doneW: 64, panelW: 320, panelH: 180, panelTop: 26
  }
}
export function circleCfg(profile) {
  if (!profile || profile.screen.shape !== 'circle') return null
  return CIRCLE_CFG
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

/** 根据屏幕/舞台参数计算一套可复用的 UI 尺寸（设计坐标；物理像素 = 设计 px × stage.scale） */
export function computeLayout(profile) {
  const st = profile.stage || {}
  const s = Number(st.scale) || 1
  const x = Number(st.x) || 0
  const w = profile.screen.w
  const h = profile.screen.h
  const vw = w / s
  const vh = h / s
  const cap = Number(profile.screen.cap) || 0
  const safeBottom = cap > 0 ? Math.round(cap / s) + 4 : 8
  const narrow = vw < 426
  let cw = 432
  let left = 0
  let art = 164
  let artTop = 112
  let barTop = 286
  let ctrlTop = 318
  let headerTop = 26
  let lyricTop = 150
  let lyricFont = 19
  let lyricPitch = 27
  let lyricSubFont = 14
  let lyricSubPitch = 22
  if (narrow) {
    const pad = 8
    cw = Math.floor((vw - 2 * pad) / 2) * 2
    if (cw > 412) cw = 412
    left = Math.round((432 - cw) / 2)
    if (cw >= 300) {
      // 336×480 这类矩形手表：宽度裁掉约 34 设计 px，页头/列表/输入法按 344 重排
      art = 164; artTop = 112; barTop = 286; ctrlTop = 320; headerTop = 26; lyricTop = 150
      lyricFont = 19; lyricPitch = 27; lyricSubFont = 14; lyricSubPitch = 22
    } else if (cw >= 190) {
      // 手环 10/11（212×520）：原生 1:1 纵向布局；底部 54px 是系统手势条安全区，控件必须在其上方
      art = 134; artTop = 102; barTop = 250; ctrlTop = 278; headerTop = 20; lyricTop = 114
      lyricFont = 17; lyricPitch = 24; lyricSubFont = 12; lyricSubPitch = 20
    } else {
      // 手环 9（192×490）：底部 48px 系统手势条安全区
      art = 126; artTop = 100; barTop = 240; ctrlTop = 268; headerTop = 20; lyricTop = 110
      lyricFont = 16; lyricPitch = 23; lyricSubFont = 12; lyricSubPitch = 19
    }
  }
  const circle = profile.screen.shape === 'circle'
  const circleC = circle && !narrow ? circleCfg(profile) : null
  if (circleC) {
    // 圆屏：CIRCLE_CFG 直接是 432×432 设计画布的坐标，不再按 stage.scale 反算
    const P = circleC.player
    headerTop = P.headerTop
    art = P.cover; artTop = P.coverTop; barTop = P.barTop; ctrlTop = P.ctrlTop
    lyricTop = P.lyricTop
    lyricFont = 18; lyricPitch = 26; lyricSubFont = 13; lyricSubPitch = 21
  } else if (circle && !narrow) {
    headerTop = 44
    art = 138; artTop = 120; barTop = 268; ctrlTop = 302; lyricTop = 152
    lyricFont = 18; lyricPitch = 26; lyricSubFont = 13; lyricSubPitch = 21
  }
  // 歌词视口高度：只到进度条上沿为止（留 4~10px 间隙），否则折行的当前句/翻译会钻到进度条下面被盖住
  let lyricH = 132
  if (circleC) {
    lyricH = circleC.player.lyricH
  } else {
    lyricH = Math.max(60, Math.min(132, barTop - lyricTop - 4))
  }
  const kbArc = narrow && cw >= 190 && cw <= 200
  // 设计画布高度：方屏（及窄屏）沿用 432×514；圆屏用 432×432 方形画布铺满整块圆屏
  const canvasH = circleC ? 432 : 514
  return {
    narrow, circle, kbArc, s, x, vh, canvasH, safeBottom, cw, left, right: 432 - left - cw,
    art, artLeft: Math.round((432 - art) / 2), artTop, barTop, ctrlTop, headerTop,
    lyricTop, lyricH, lyricFont, lyricPitch, lyricSubFont, lyricSubPitch,
    keyW: Math.max(16, Math.floor((cw - 8) / 10)),
    cardW: Math.max(140, cw - 28)
  }
}

function narrowCss(profile, L) {
  const cw = L.cw, left = L.left, right = L.right
  const ct = profile.controls || {}
  const r = Number(ct.ring) || 60
  const sideW = Number(ct.sideW) || 56
  const sideH = Number(ct.sideH) || r
  const sideGap = Math.min(Number(ct.sideGap) || 6, Math.max(2, Math.floor((cw - r - 2 * sideW) / 4)))
  const bottomH = Number(ct.bottomH) || 60
  const botW = Math.min(Number(ct.botBtnW) || 60, Math.floor((cw - 12) / 3))
  const botGap = Math.min(Number(ct.botGap) || 3, Math.max(1, Math.floor((cw - 3 * botW) / 6)))
  const hTitleFs = cw >= 300 ? 24 : (cw >= 190 ? 20 : 19)
  const rowH = cw >= 300 ? 72 : 66
  const rowPadL = cw >= 300 ? 16 : 12
  const rowPadR = cw >= 300 ? 14 : 10
  const rowInner = cw - rowPadL - rowPadR
  const rowIcon = cw >= 300 ? 24 : 22
  const rowMainW = rowInner - rowIcon - 12
  const srTapW = Math.max(50, cw - 8 - 6 - 20 - 4 - (cw >= 300 ? 38 : 30) - 3 - (cw >= 300 ? 38 : 30))
  const srBtn = cw >= 300 ? 38 : 30
  const mRowPad = cw >= 300 ? 14 : 10
  const mIc = cw >= 300 ? 46 : 38
  const mChev = cw >= 300 ? 22 : 16
  const mLabelW = cw - mRowPad * 2 - mIc - 8 - mChev - 10
  const vBtnW = Math.floor((cw - 24) / 2)
  const confirmBtnW = Math.floor((L.cardW - 24 - 16) / 2)
  const kbKey = Math.max(16, Math.floor((cw - 8) / 10))
  const kbKeyFs = kbKey >= 30 ? 20 : (kbKey >= 18 ? 15 : 14)
  const candBoxW = cw - 8 - 30 - 4 - 30 - 4
  const candScrollW = candBoxW - 6 - 28
  const candPW = Math.floor((cw - 16) / 6)
  // 手环 10/11（192 宽）用 MiBandBox 风格弧形圆键键盘；其余窄屏保持原网格键盘
  const kbCss = L.kbArc
    ? `
/* 手环 10/11 弧形圆键键盘容器（内部几何见 InputMethod.ux 的 .kbArc） */
.kb { left: ${left}px; bottom: ${L.safeBottom}px; width: ${cw}px; height: 304px; border-radius: 24px; background-color: #0B0E14; }
.kbIn { left: 0px; top: 0px; width: ${cw}px; height: 304px; }
`
    : `
.kb { left: ${left}px; bottom: ${L.safeBottom}px; width: ${cw}px; }
.kbIn { left: 0px; top: 0px; width: ${cw}px; height: 204px; }
.kbGrid { width: ${cw}px; }
.kbCompose { left: 0px; top: 0px; width: ${cw}px; height: 20px; line-height: 20px; font-size: ${cw >= 300 ? 15 : 13}px; }
.kbBar { left: 4px; top: 22px; width: ${cw - 8}px; height: 40px; }
.kbLang { width: ${cw >= 300 ? 40 : 30}px; height: ${cw >= 300 ? 40 : 38}px; border-radius: 8px; }
.kbLangT { font-size: ${cw >= 300 ? 16 : 13}px; }
.kbCandBox { width: ${candBoxW}px; height: ${cw >= 300 ? 40 : 38}px; margin-left: 4px; margin-right: 4px; border-radius: 10px; }
.kbCandScroll { width: ${candScrollW}px; height: 34px; }
.kbCandRow { height: 34px; padding-left: 6px; padding-right: 6px; }
.kbCand { height: 34px; line-height: 34px; font-size: ${cw >= 300 ? 22 : 19}px; margin-right: 8px; }
.kbCandMore { width: 28px; height: 34px; border-radius: 8px; }
.kbCandMoreT { font-size: 16px; }
.kbDel { width: 30px; height: 38px; }
.kbCandPanel { left: 4px; top: 64px; width: ${cw - 8}px; height: 160px; border-radius: 10px; }
.kbCandPScroll { left: 2px; top: 2px; width: ${cw - 12}px; height: 152px; }
.kbCandPGrid { width: ${cw - 16}px; }
.kbCandP { width: ${candPW}px; height: 28px; line-height: 28px; font-size: ${candPW >= 50 ? 20 : 16}px; }
.kbRow { left: 4px; width: ${cw - 8}px; height: 42px; }
.kbRow1 { top: 66px; }
.kbRow2 { top: 110px; }
.kbRow3 { top: 154px; }
.kbKey { width: ${kbKey}px; height: 40px; margin-left: 0px; margin-right: 0px; line-height: 40px; font-size: ${kbKeyFs}px; border-radius: 7px; }
.kbSpace { width: ${Math.max(34, Math.floor(cw * 0.28))}px; height: 40px; margin-left: 3px; line-height: 40px; font-size: 13px; border-radius: 7px; }
.kbDone { width: ${Math.max(34, Math.floor(cw * 0.22))}px; height: 40px; margin-left: 3px; line-height: 40px; font-size: 13px; border-radius: 7px; }
`
  const band10Css = profile.id === 'band10'
    ? `
/* ===== 手环 10/11 视觉精修（参考 BandBox：近黑底 + 深色圆角卡片 + LX 绿点缀） ===== */
.page { background-color: #06080C; }
/* 播放页 */
.nHead { top: 42px; }
.nArt { top: 124px; background-color: #131923; }
.pBar.nBar { top: 272px; }
.nCur { top: 280px; }
.nDur { top: 280px; }
.nHint { color: #69758A; font-size: 9px; }
.nArtPh { opacity: 0.46; }
.nSide { width: 46px; height: 46px; margin-left: 8px; margin-right: 8px; border-radius: 23px; background-color: #121822; }
.nSideIc { opacity: 1; }
.nMode { width: 32px; height: 32px; border-radius: 16px; }
.nModeIc { width: 20px; height: 20px; }
.nSpacer { width: 32px; }
.nRing { background-color: #123326; border-width: 3px; }
.nCtrl { top: 322px; }
.nBottom { top: 402px; height: 52px; }
.nBotBtn { height: 52px; border-radius: 18px; background-color: #121822; }
.nBotIc { width: 42px; height: 42px; }
/* 搜索页 */
.srBox { top: 72px; height: 46px; border-radius: 23px; background-color: #141A24; border: 2px solid #26303F; }
.srBoxOn { background-color: #10251C; border: 2px solid #4DAF7C; }
.srKw { font-size: 15px; }
.srPh { font-size: 12px; color: #7E889C; }
.srCheck { width: 28px; height: 28px; border-radius: 14px; }
.srCheckT { font-size: 16px; height: 26px; line-height: 22px; }
.srClear { width: 28px; height: 28px; border-radius: 14px; }
.srClearT { font-size: 18px; height: 26px; line-height: 22px; }
.srTip { top: 122px; font-size: 9px; }
.emIc { opacity: 0.42; }
/* 列表 / 二级菜单卡片 */
.row { background-color: #131923; }
.mRow { background-color: #131923; }
.mTitle { font-weight: 700; }
`
    : ''
  return `
/* ===== 窄屏逐控件重排（${profile.id}: 物理 ${profile.screen.w}×${profile.screen.h}，设计内容宽 ${cw}） ===== */
/* 列表页 */
.lBack { left: ${left}px; top: 30px; }
.hTitle { left: ${left + 40}px; top: 30px; width: ${Math.max(60, cw - 40 - 68)}px; height: 36px; line-height: 36px; font-size: ${hTitleFs}px; }
.chip { left: ${432 - right - 66}px; right: auto; top: 34px; height: 28px; padding-left: 8px; padding-right: 8px; border-radius: 14px; }
.chipT { font-size: 12px; }
.hDiag, .hVer { display: none; }
.xfer { left: ${left}px; width: ${cw}px; height: 92px; border-radius: 20px; padding: 12px 12px 0px 12px; }
.xRow { width: ${cw - 24}px; height: 26px; }
.xName { width: ${cw - 74}px; height: 26px; line-height: 26px; font-size: 15px; }
.xPct { width: 50px; height: 26px; line-height: 26px; font-size: 13px; }
.bar { margin-top: 8px; width: ${cw - 24}px; height: 6px; border-radius: 3px; }
.barIn { height: 6px; border-radius: 3px; }
.xSub { margin-top: 6px; width: ${cw - 24}px; height: 18px; line-height: 18px; font-size: 11px; }
.list { left: ${left}px; width: ${cw}px; }
.row { width: ${cw}px; height: ${rowH}px; margin-bottom: 8px; border-radius: 18px; padding-left: ${rowPadL}px; padding-right: ${rowPadR}px; }
.rowHit { width: ${rowInner}px; height: ${rowH}px; }
.rowMain { width: ${rowMainW}px; height: ${rowH - 14}px; }
.rowT { width: ${rowMainW}px; height: 28px; line-height: 28px; font-size: ${cw >= 300 ? 18 : 17}px; }
.rowS { width: ${rowMainW}px; height: 18px; line-height: 18px; font-size: ${cw >= 300 ? 13 : 12}px; }
.rowPlay { width: ${rowIcon}px; height: ${rowIcon}px; margin-left: 12px; }
.dlBtn { width: ${cw >= 300 ? 42 : 38}px; height: 50px; margin-left: 6px; }
.dlIc { width: ${cw >= 300 ? 26 : 24}px; height: ${cw >= 300 ? 26 : 24}px; }
.moreRow { width: ${cw}px; height: 48px; border-radius: 18px; }
.empty { width: ${cw}px; height: 260px; }
.emIc { width: 48px; height: 48px; margin-bottom: 8px; }
.emT { height: 26px; line-height: 26px; font-size: 17px; }
.emS { height: 18px; line-height: 18px; font-size: ${cw >= 190 ? 11 : 10}px; }
.pad { width: ${cw}px; }
.mini { left: ${left}px; bottom: ${L.safeBottom}px; width: ${cw}px; height: 58px; border-radius: 18px; padding-left: 12px; padding-right: 10px; }
.miniIc { width: 22px; height: 22px; }
.miniMain { margin-left: 8px; width: ${cw - 68}px; height: 42px; }
.miniT { width: ${cw - 68}px; height: 22px; line-height: 22px; font-size: 15px; }
.miniS { width: ${cw - 68}px; height: 16px; line-height: 16px; font-size: 10px; }
.loveTip { left: ${left + 40}px; top: 66px; width: ${Math.max(60, cw - 48)}px; height: 16px; line-height: 16px; font-size: 11px; }

/* 搜索页 + 键盘 */
.srBox { left: ${left}px; top: 78px; width: ${cw}px; height: 50px; border-radius: 25px; padding-left: 8px; padding-right: 6px; }
.srIc { width: 20px; height: 20px; margin-right: 4px; }
.srTap { width: ${srTapW}px; height: 40px; }
.srKw { width: ${srTapW}px; height: 34px; line-height: 34px; font-size: 17px; }
.srPh { width: ${srTapW}px; height: 34px; line-height: 34px; font-size: ${cw >= 300 ? 15 : 13}px; }
.srCheck { width: ${srBtn}px; height: ${srBtn}px; border-radius: ${srBtn / 2}px; margin-right: 3px; }
.srCheckT { font-size: ${srBtn >= 38 ? 20 : 17}px; height: ${srBtn - 4}px; line-height: ${srBtn - 6}px; }
.srClear { width: ${srBtn}px; height: ${srBtn}px; border-radius: ${srBtn / 2}px; }
.srClearT { font-size: ${srBtn >= 38 ? 20 : 18}px; height: ${srBtn - 4}px; line-height: ${srBtn - 6}px; }
.srTip { left: ${left}px; top: 132px; width: ${cw}px; height: 20px; line-height: 20px; font-size: 11px; }
${kbCss}

/* 全部歌单 */
.mTitle { left: ${left}px; top: 24px; width: ${cw}px; height: 36px; line-height: 36px; font-size: 22px; }
.mList { left: ${left}px; top: 76px; width: ${cw}px; }
.mRow { width: ${cw}px; height: ${cw >= 300 ? 72 : 66}px; margin-bottom: 8px; border-radius: 18px; padding-left: ${mRowPad}px; padding-right: ${mRowPad}px; }
.mIc { width: ${mIc}px; height: ${mIc}px; }
.mLabel { margin-left: 8px; width: ${mLabelW}px; height: 36px; line-height: 36px; font-size: ${cw >= 300 ? 21 : 17}px; }
.mChev { width: ${mChev}px; height: ${mChev}px; }
.mVer { left: ${left}px; top: 500px; width: ${cw}px; height: 14px; line-height: 14px; font-size: 10px; }
.plNew { left: ${left + cw - 88}px; right: auto; width: 88px; padding-left: 0px; padding-right: 0px; }
.plTip { left: ${left + 40}px; width: ${Math.max(60, cw - 48)}px; height: 16px; line-height: 16px; font-size: 11px; }
.plManage { left: ${left + cw - 70}px; right: auto; width: 52px; }
.plDetailBar { left: ${left + 40}px; width: ${Math.max(80, cw - 48)}px; }
.addBtn, .plMoreBtn, .plDelSong { width: ${cw >= 300 ? 38 : 32}px; height: ${cw >= 300 ? 38 : 32}px; border-radius: 19px; margin-left: 3px; }
.plPickMask { left: ${left}px; width: ${cw}px; height: 514px; }
.plPickCard { width: ${Math.min(304, cw - 12)}px; }
.plPickS, .plPickList, .plPickRow, .plPickEmpty { width: ${Math.min(264, cw - 48)}px; }
.plPickRowT { width: ${Math.min(148, cw - 180)}px; }
.plPickRowS { width: ${Math.min(90, cw - 132)}px; }

/* 音量页 */
.pBack { left: ${left}px; top: 24px; height: 36px; }
.pBackIc { width: 22px; height: 22px; }
.pBackT { height: 34px; line-height: 34px; font-size: 14px; }
.vTitle { left: ${left}px; top: 62px; width: ${cw}px; height: 22px; line-height: 22px; font-size: 14px; }
.vPct { left: ${left}px; top: 84px; width: ${cw}px; height: 66px; line-height: 66px; font-size: 54px; }
.vBar { left: ${left}px; top: 158px; width: ${cw}px; height: 10px; border-radius: 5px; }
.vBarIn { height: 10px; border-radius: 5px; }
.vBtns { left: ${left}px; top: 178px; width: ${cw}px; height: 76px; }
.vBtn { width: ${vBtnW}px; height: 70px; border-radius: 22px; margin-left: 6px; margin-right: 6px; }
.vBtnT { font-size: 38px; }
.vGainHead { left: ${left}px; top: 264px; width: ${cw}px; height: 22px; }
.vGainLab { font-size: 13px; }
.vGainVal { font-size: 13px; }
.vGainBar { left: ${left}px; top: 296px; width: ${cw}px; height: 12px; border-radius: 6px; }
.vGainIn { height: 12px; border-radius: 6px; }
.vGainTick { height: 12px; }
.vGainDot { top: -4px; width: 20px; height: 20px; border-radius: 10px; border-width: 3px; }
.vHint { left: ${left}px; top: 324px; width: ${cw}px; height: 36px; line-height: 18px; font-size: 11px; }

/* 同步 / 直连下载全屏进度 */
.sHead { left: ${left}px; top: 26px; height: 32px; }
.sDot { width: 8px; height: 8px; border-radius: 4px; }
.sHeadT { margin-left: 6px; height: 32px; line-height: 32px; font-size: 19px; }
.sPct { left: ${left}px; top: 62px; width: ${cw}px; height: 88px; line-height: 88px; font-size: 64px; }
.sName { left: ${left}px; top: 160px; width: ${cw}px; height: 26px; line-height: 26px; font-size: 17px; }
.sSinger { left: ${left}px; top: 188px; width: ${cw}px; height: 20px; line-height: 20px; font-size: 12px; }
.sBar { left: ${left}px; top: 226px; width: ${cw}px; height: 8px; border-radius: 4px; }
.sBarIn { height: 8px; border-radius: 4px; }
.sInfo { left: ${left}px; top: 244px; height: 18px; line-height: 18px; font-size: 11px; }
.sChunk { left: ${left}px; top: 264px; width: ${cw}px; height: 18px; line-height: 18px; font-size: 11px; text-align: left; }
.sTip { left: ${left}px; top: 300px; width: ${cw}px; height: 64px; border-radius: 18px; }
.sTipT { font-size: 15px; }
.sTipS { margin-top: 4px; font-size: 10px; }
.sCancel { left: ${left}px; top: 404px; width: ${cw}px; height: 54px; border-radius: 27px; }
.sCancelT { font-size: 16px; }

/* 播放页：封面、进度条、控制键、底部键按机型纵向铺满 */
.nHead { left: ${left}px; top: ${L.headerTop}px; width: ${cw}px; height: 80px; }
.nTitle { width: ${cw}px; height: 28px; line-height: 28px; font-size: ${cw >= 300 ? 23 : 20}px; }
.nSinger { width: ${cw}px; height: 18px; line-height: 18px; font-size: 12px; }
.nSrc { height: 15px; min-width: 28px; margin-top: 1px; }
.nSrcT { height: 15px; line-height: 14px; font-size: 9px; }
.nHint { width: ${cw}px; height: 14px; line-height: 14px; font-size: 10px; }
.nArt { left: ${L.artLeft}px; top: ${L.artTop}px; width: ${L.art}px; height: ${L.art}px; border-radius: ${Math.round(L.art / 2)}px; }
.nArtImg { width: ${L.art}px; height: ${L.art}px; border-radius: ${Math.round(L.art / 2)}px; }
.nArtPh { width: ${Math.round(L.art * 0.45)}px; height: ${Math.round(L.art * 0.45)}px; }
.lyHead { left: ${left}px; top: 64px; width: ${cw}px; height: 50px; }
.lyCoverBox { width: 46px; height: 46px; }
.lyCover { width: 46px; height: 46px; border-radius: 12px; }
.lyCoverOn { width: 46px; height: 46px; border-radius: 12px; }
.lyHeadTxt { margin-left: 8px; width: ${cw - 106}px; height: 46px; }
.lyTitle { width: ${cw - 106}px; height: 24px; line-height: 24px; font-size: 16px; }
.lySinger { width: ${cw - 106}px; height: 18px; line-height: 18px; font-size: 11px; }
.lySetBtn { right: 0px; top: 5px; width: 44px; height: 40px; border-radius: 20px; }
.lySetT { font-size: 12px; }
.lyStage { left: ${left}px; top: ${L.lyricTop}px; width: ${cw}px; height: ${L.lyricH}px; }
.lyEmpty { top: 48px; width: ${cw}px; font-size: 12px; }
.lyFadeTop { left: ${left}px; top: ${L.lyricTop}px; width: ${cw}px; height: 16px; }
.lyFadeBot { left: ${left}px; top: ${L.lyricTop + L.lyricH - 16}px; width: ${cw}px; height: 16px; }
.pBar.nBar { left: ${left}px; top: ${L.barTop}px; width: ${cw}px; height: 5px; border-radius: 3px; }
.nBarIn { height: 5px; border-radius: 3px; }
.nCur { left: ${left}px; top: ${L.barTop + 8}px; height: 16px; line-height: 16px; font-size: 11px; }
.nDur { left: ${left + cw - 62}px; top: ${L.barTop + 8}px; width: 62px; height: 16px; line-height: 16px; font-size: 11px; }
.nCtrl { top: ${L.ctrlTop}px; height: ${sideH}px; }
.nSide { width: ${sideW}px; height: ${sideH}px; margin-left: ${sideGap}px; margin-right: ${sideGap}px; }
.nSideIc { width: ${Number(ct.sideIcon) || 40}px; height: ${Number(ct.sideIcon) || 40}px; }
.nRing { width: ${r}px; height: ${r}px; border-radius: ${Math.round(r / 2)}px; border: ${Number(ct.ringBorder) || 4}px solid #4DAF7C; }
.nPlayIc { width: ${Number(ct.play) || 30}px; height: ${Number(ct.play) || 30}px; }
.nBottom { top: ${Number(ct.bottomTop) || 430}px; height: ${bottomH}px; }
.nBotBtn { width: ${botW}px; height: ${Number(ct.botBtnH) || 60}px; margin-left: ${botGap}px; margin-right: ${botGap}px; }
.nBotIc { width: ${Math.min(Number(ct.botIcon) || 42, botW - 14)}px; height: ${Math.min(Number(ct.botIcon) || 42, botW - 14)}px; }

/* 删除确认 / 诊断浮层 */
.confirmCard { width: ${L.cardW}px; padding: 16px 12px 12px 12px; border-radius: 18px; }
.confirmT { font-size: 15px; }
.confirmS { margin-top: 8px; width: ${L.cardW - 28}px; font-size: 12px; }
.confirmS2 { margin-top: 4px; font-size: 11px; }
.confirmRow { margin-top: 12px; }
.confirmBtn { width: ${confirmBtnW}px; height: 44px; margin-left: 4px; margin-right: 4px; border-radius: 22px; }
.confirmBtnT { font-size: 13px; }
.diag { left: ${left - 4}px; width: ${cw + 8}px; padding: 10px; border-radius: 14px; }
.diagT { width: ${cw - 12}px; font-size: 12px; line-height: 18px; }
.diagH { margin-top: 6px; font-size: 11px; }
${band10Css}
`
}

function circleCss(profile, L) {
  const C = circleCfg(profile)
  if (!C) return ''
  const P = C.player
  const colW = C.colW
  const colL = Math.round((432 - colW) / 2)
  const coverD = P.cover
  const coverL = Math.round((432 - coverD) / 2)
  const padX = 12
  const xferInner = colW - padX * 2
  const rowPadL = 14, rowPadR = 12
  const rowInner = colW - rowPadL - rowPadR
  const rowTextW = rowInner - 44
  const srPadL = 12, srPadR = 8
  const srTapW = colW - 4 - srPadL - srPadR - 22 - 8 - 34 - 5 - 40
  const mPad = 12, mIc = 40, mGap = 12, mChev = 18
  const mLabelW = colW - mPad * 2 - mIc - mGap - mChev
  const volBtnW = 116, volMarc = 6
  const cardW = 272
  const confirmS = 244
  const diagInner = colW - 22
  const lyricHeadW = 264
  const lyricHeadL = Math.round((432 - lyricHeadW) / 2)
  const lyricHeadH = 56
  const lyricHeadTxtW = lyricHeadW - 54
  const lyStageTop = P.lyricTop
  const lyStageH = P.lyricH
  const miniW = 300
  const miniL = Math.round((432 - miniW) / 2)
  const miniMainW = miniW - 14 - 12 - 22 - 10
  const headerW = P.headerW
  const headerL = Math.round((432 - headerW) / 2)
  return `
/* ===== 圆屏手表（${profile.id}）432×432 设计画布：内容沿居中安全列铺开，四角避让圆边 ===== */
/* ---- 播放页 ---- */
.nHead { left: ${headerL}px; top: ${P.headerTop}px; width: ${headerW}px; height: 80px; }
.nTitle { width: ${headerW}px; height: 30px; line-height: 30px; font-size: 24px; }
.nSinger { width: ${headerW}px; height: 18px; line-height: 18px; font-size: 13px; }
.nSrc { height: 15px; min-width: 30px; margin-top: 1px; }
.nSrcT { height: 15px; line-height: 14px; font-size: 10px; }
.nHint { width: ${headerW}px; height: 14px; line-height: 14px; font-size: 11px; }
.nArt { left: ${coverL}px; top: ${P.coverTop}px; width: ${coverD}px; height: ${coverD}px; border-radius: ${Math.round(coverD / 2)}px; }
.nArtImg { width: ${coverD}px; height: ${coverD}px; border-radius: ${Math.round(coverD / 2)}px; }
.nArtPh { width: 58px; height: 58px; }
.pBar.nBar { left: ${colL}px; top: ${P.barTop}px; width: ${colW}px; height: 6px; border-radius: 3px; }
.nBarIn { height: 6px; border-radius: 3px; }
.nCur { left: ${colL}px; top: ${P.barTop + 8}px; height: 16px; line-height: 16px; font-size: 12px; }
.nDur { left: ${colL + colW - 56}px; top: ${P.barTop + 8}px; width: 56px; height: 16px; line-height: 16px; font-size: 12px; }
.nCtrl { top: ${P.ctrlTop}px; height: ${P.sideH}px; }
.nSide { width: ${P.sideW}px; height: ${P.sideH}px; margin-left: ${P.sideGap}px; margin-right: ${P.sideGap}px; }
.nSideIc { width: ${P.sideIcon}px; height: ${P.sideIcon}px; }
.nMode { width: 34px; height: 34px; border-radius: 17px; }
.nModeIc { width: 22px; height: 22px; }
.nSpacer { width: 34px; }
.nRing { width: ${P.ring}px; height: ${P.ring}px; border-radius: ${Math.round(P.ring / 2)}px; border: ${P.ringBorder}px solid #4DAF7C; }
.nPlayIc { width: ${P.play}px; height: ${P.play}px; }
.nBottom { top: ${P.bottomTop}px; height: ${P.bottomH}px; }
.nBotBtn { width: ${P.botW}px; height: ${P.botH}px; margin-left: ${P.botGap}px; margin-right: ${P.botGap}px; }
.nBotIc { width: ${P.botIcon}px; height: ${P.botIcon}px; }
/* ---- 歌词页 ---- */
.lyHead { left: ${lyricHeadL}px; top: ${P.lyricHeadTop}px; width: ${lyricHeadW}px; height: ${lyricHeadH}px; }
.lyCoverBox { width: 44px; height: 44px; }
.lyCover { width: 44px; height: 44px; border-radius: 12px; }
.lyCoverOn { width: 44px; height: 44px; border-radius: 12px; }
.lyHeadTxt { margin-left: 10px; width: ${lyricHeadW - 54 - 48}px; height: ${lyricHeadH}px; }
.lyTitle { width: ${lyricHeadW - 54 - 48}px; height: 26px; line-height: 26px; font-size: 17px; }
.lySinger { width: ${lyricHeadW - 54 - 48}px; height: 16px; line-height: 16px; font-size: 12px; }
.lySetBtn { right: 0px; top: 2px; width: 44px; height: 40px; border-radius: 20px; }
.lySetT { font-size: 12px; }
.lyStage { left: ${colL}px; top: ${lyStageTop}px; width: ${colW}px; height: ${lyStageH}px; }
.lyEmpty { top: 60px; width: ${colW}px; font-size: 13px; }
.lyFadeTop { left: ${colL}px; top: ${lyStageTop}px; width: ${colW}px; height: 16px; }
.lyFadeBot { left: ${colL}px; top: ${lyStageTop + lyStageH - 16}px; width: ${colW}px; height: 16px; }
/* ---- 列表页头 / 传输卡片 ---- */
.lBack { left: 86px; top: 46px; width: 40px; height: 40px; }
.hTitle { left: 126px; top: 46px; width: 96px; height: 40px; line-height: 40px; font-size: 22px; }
.chip { right: 78px; top: 52px; height: 30px; padding-left: 8px; padding-right: 10px; border-radius: 15px; }
.dot { width: 6px; height: 6px; border-radius: 3px; }
.chipT { margin-left: 4px; font-size: 12px; }
.hDiag { right: 158px; top: 52px; height: 30px; padding-left: 10px; padding-right: 10px; border-radius: 15px; }
.hDiagT { font-size: 12px; }
.hVer { left: 126px; top: 88px; font-size: 10px; }
.loveTip { left: 66px; top: 88px; width: 300px; font-size: 11px; }
.xfer { left: ${colL}px; top: 96px; width: ${colW}px; height: 88px; border-radius: 22px; padding: 12px ${padX}px 0px ${padX}px; }
.xRow { width: ${xferInner}px; height: 26px; }
.xName { width: ${xferInner - 56}px; height: 26px; line-height: 26px; font-size: 15px; }
.xPct { width: 56px; height: 26px; line-height: 26px; font-size: 13px; }
.bar { margin-top: 8px; width: ${xferInner}px; height: 8px; border-radius: 4px; }
.barIn { height: 8px; border-radius: 4px; }
.xSub { margin-top: 6px; width: ${xferInner}px; height: 16px; line-height: 16px; font-size: 11px; }
.list { left: ${colL}px; width: ${colW}px; }
.row { width: ${colW}px; height: 62px; margin-bottom: 8px; border-radius: 20px; padding-left: ${rowPadL}px; padding-right: ${rowPadR}px; }
.rowHit { width: ${rowInner}px; height: 62px; }
.rowMain { width: ${rowTextW}px; height: 46px; }
.rowT { width: ${rowTextW}px; height: 24px; line-height: 24px; font-size: 18px; }
.rowS { width: ${rowTextW}px; height: 17px; line-height: 17px; font-size: 13px; }
.rowPlay { width: 24px; height: 24px; }
.dlBtn { width: 38px; height: 46px; margin-left: 6px; }
.dlIc { width: 24px; height: 24px; }
.empty { width: ${colW}px; height: 230px; }
.emIc { width: 48px; height: 48px; }
.emT { font-size: 18px; }
.emS { font-size: 12px; }
.mini { left: ${miniL}px; bottom: 64px; width: ${miniW}px; height: 48px; border-radius: 20px; padding-left: 14px; padding-right: 12px; }
.miniIc { width: 22px; height: 22px; }
.miniMain { margin-left: 10px; width: ${miniMainW}px; height: 40px; }
.miniT { width: ${miniMainW}px; height: 22px; line-height: 22px; font-size: 15px; }
.miniS { width: ${miniMainW}px; height: 15px; line-height: 15px; font-size: 11px; }
/* ---- 搜索 ---- */
.srBox { left: ${colL}px; top: 84px; width: ${colW}px; height: 50px; border-radius: 25px; padding-left: ${srPadL}px; padding-right: ${srPadR}px; }
.srIc { width: 22px; height: 22px; margin-right: 8px; }
.srTap { width: ${srTapW}px; height: 38px; }
.srKw { width: ${srTapW - 6}px; height: 34px; line-height: 34px; font-size: 17px; }
.srPh { width: ${srTapW - 6}px; height: 34px; line-height: 34px; font-size: 15px; }
.srCheck { width: 34px; height: 34px; border-radius: 17px; margin-right: 5px; }
.srCheckT { font-size: 19px; }
.srClear { width: 40px; height: 34px; border-radius: 17px; }
.srClearT { font-size: 20px; }
.srTip { left: 66px; top: 136px; width: 300px; height: 14px; line-height: 14px; font-size: 11px; }
.moreRow { width: ${colW}px; height: 44px; }
.moreT { font-size: 14px; }
/* ---- 全部歌单 ---- */
.mTitle { left: ${colL}px; top: 18px; width: ${colW}px; height: 34px; line-height: 34px; font-size: 24px; }
.mList { left: 66px; top: 62px; width: 300px; }
.mRow { width: 300px; height: 56px; margin-bottom: 5px; border-radius: 18px; padding-left: ${mPad}px; padding-right: ${mPad}px; }
.mIc { width: ${mIc}px; height: ${mIc}px; }
.mLabel { margin-left: ${mGap}px; width: ${mLabelW}px; height: 34px; line-height: 34px; font-size: 18px; }
.mChev { width: ${mChev}px; height: ${mChev}px; }
.mVer { left: 66px; top: 376px; width: 300px; height: 14px; line-height: 14px; font-size: 10px; }
/* ---- 我的歌单 / 歌单详情 / 加入歌单（圆屏安全列） ---- */
.hTitle { width: 120px; }
.chip { right: 86px; }
.plNew { left: 264px; right: auto; top: 52px; width: 88px; height: 30px; padding-left: 0px; padding-right: 0px; border-radius: 15px; }
.plTip { left: 126px; top: 88px; width: 200px; height: 16px; line-height: 16px; font-size: 11px; }
.plManage { left: 298px; right: auto; top: 52px; width: 54px; height: 30px; border-radius: 15px; }
.plDetailBar { left: 126px; top: 88px; width: 226px; height: 30px; }
.plList { left: ${colL}px; top: 108px; width: ${colW}px; height: 260px; }
.plDetailList { left: ${colL}px; top: 122px; width: ${colW}px; height: 246px; }
.addBtn, .plMoreBtn, .plDelSong { width: 38px; height: 38px; border-radius: 19px; margin-left: 4px; }
.plPickMask { left: 0px; top: 0px; width: 432px; height: 432px; }
.plPickCard { width: 288px; padding: 16px 14px 12px 14px; border-radius: 18px; }
.plPickT { font-size: 17px; }
.plPickS, .plPickList, .plPickRow, .plPickEmpty { width: 256px; }
.plPickRowT { width: 140px; }
.plPickRowS { width: 86px; }
.plPickNew, .plPickCancel { width: 136px; height: 38px; }
.plEditHint { left: ${colL}px; top: 148px; width: ${colW}px; height: 18px; line-height: 18px; font-size: 11px; }
.plSaveBtn { left: 144px; top: 182px; width: 144px; height: 42px; border-radius: 21px; }
.plSaveT { font-size: 16px; }
/* ---- 音量 ---- */
.pBack { left: 92px; top: 38px; height: 36px; }
.vTitle { left: ${colL}px; top: 72px; width: ${colW}px; height: 20px; line-height: 20px; font-size: 13px; }
.vPct { left: ${colL}px; top: 90px; width: ${colW}px; height: 64px; line-height: 64px; font-size: 56px; }
.vBar { left: ${colL}px; top: 166px; width: ${colW}px; height: 10px; border-radius: 5px; }
.vBarIn { height: 10px; border-radius: 5px; }
.vBtns { top: 188px; height: 72px; }
.vBtn { width: ${volBtnW}px; height: 64px; border-radius: 22px; margin-left: ${volMarc}px; margin-right: ${volMarc}px; }
.vBtnT { font-size: 38px; }
.vGainHead { left: ${colL}px; top: 268px; width: ${colW}px; height: 20px; }
.vGainLab { font-size: 12px; }
.vGainVal { font-size: 12px; }
.vGainBar { left: ${colL}px; top: 300px; width: ${colW}px; height: 12px; border-radius: 6px; }
.vGainIn { height: 12px; border-radius: 6px; }
.vGainTick { height: 12px; }
.vGainDot { top: -4px; width: 20px; height: 20px; border-radius: 10px; border-width: 3px; }
.vHint { left: ${colL}px; top: 328px; width: ${colW}px; height: 34px; line-height: 17px; font-size: 11px; }
/* ---- 同步 / 下载进度 ---- */
.sHead { left: 84px; top: 40px; height: 32px; }
.sDot { width: 8px; height: 8px; border-radius: 4px; }
.sHeadT { font-size: 19px; }
.sPct { left: ${colL}px; top: 76px; width: ${colW}px; height: 92px; line-height: 92px; font-size: 70px; }
.sName { left: ${colL}px; top: 170px; width: ${colW}px; height: 24px; line-height: 24px; font-size: 17px; }
.sSinger { left: ${colL}px; top: 196px; width: ${colW}px; height: 16px; line-height: 16px; font-size: 12px; }
.sBar { left: ${colL}px; top: 220px; width: ${colW}px; height: 10px; border-radius: 5px; }
.sBarIn { height: 10px; border-radius: 5px; }
.sInfo { left: ${colL}px; top: 236px; height: 16px; line-height: 16px; font-size: 11px; }
.sChunk { left: ${colL + colW - 150}px; top: 236px; width: 150px; height: 16px; line-height: 16px; font-size: 11px; }
.sTip { left: 66px; top: 262px; width: 300px; height: 50px; border-radius: 20px; }
.sTipT { font-size: 15px; }
.sTipS { font-size: 11px; }
.sCancel { left: 78px; top: 320px; width: 276px; height: 44px; border-radius: 22px; }
.sCancelT { font-size: 15px; }
/* ---- 删除确认 / 诊断浮层 ---- */
.confirmCard { width: ${cardW}px; padding: 16px 12px 12px 12px; border-radius: 18px; }
.confirmT { font-size: 15px; }
.confirmS { margin-top: 8px; width: ${confirmS}px; font-size: 12px; }
.confirmS2 { margin-top: 4px; font-size: 11px; }
.confirmRow { margin-top: 12px; }
.confirmBtn { width: 112px; height: 44px; margin-left: 4px; margin-right: 4px; border-radius: 22px; }
.confirmBtnT { font-size: 13px; }
.diag { left: ${colL}px; top: 96px; width: ${colW}px; padding: 10px; border-radius: 14px; }
.diagT { width: ${diagInner}px; font-size: 12px; line-height: 17px; }
.diagH { margin-top: 6px; font-size: 11px; }
`
}

/** 圆屏键盘（MiBandBox 风格）：整块贴底，控制栏按弦宽内收，字母行居中，空格/完成独立成行 */
function circleInputCss(profile, L) {
  const C = circleCfg(profile)
  if (!C || L.narrow) return ''
  const I = C.ime
  const rootH = I.rootH
  const kbW = I.kbW
  const kbL = Math.round((432 - kbW) / 2)
  const ctlH = I.ctlH
  const barTop = I.barTop
  const keyH = I.keyH
  const keyW = I.keyW
  const rowW = kbW
  const row1 = I.rowTop[0], row2 = I.rowTop[1], row3 = I.rowTop[2]
  const spaceTop = I.spaceTop
  const spaceH = I.spaceH
  const spaceW = I.spaceW
  const doneW = I.doneW
  const candBoxW = kbW - 46 - 44 - 10
  const candScrollW = candBoxW - 34 - 4
  const panelW = I.panelW
  const panelH = I.panelH
  const panelL = Math.round((432 - panelW) / 2)
  const panelTop = I.panelTop
  const candP = Math.floor((panelW - 8) / 6)
  return `
/* lx-circle-ime: ${profile.id} 圆屏键盘（432×432 画布，设计坐标；整块贴底、按圆的下半弦宽收排） */
.kb { left: 0px; bottom: 0px; width: 432px; height: ${rootH}px; background-color: #14161C; }
.kbIn { left: 0px; top: 0px; width: 432px; height: ${rootH}px; }
.kbGrid { left: 0px; top: 0px; width: 432px; height: ${rootH}px; }
.kbCompose { left: ${kbL}px; top: 0px; width: ${kbW}px; height: 18px; line-height: 18px; font-size: 13px; }
.kbBar { left: ${kbL}px; top: ${barTop}px; width: ${kbW}px; height: ${ctlH}px; }
.kbLang { width: 46px; height: ${ctlH}px; border-radius: 10px; }
.kbLangT { font-size: 17px; }
.kbCandBox { width: ${candBoxW}px; height: ${ctlH}px; margin-left: 5px; margin-right: 5px; border-radius: 11px; }
.kbCandScroll { width: ${candScrollW}px; height: ${ctlH - 4}px; }
.kbCandRow { height: ${ctlH - 4}px; padding-left: 8px; padding-right: 8px; }
.kbCand { height: ${ctlH - 4}px; line-height: ${ctlH - 4}px; font-size: 21px; margin-right: 9px; }
.kbCandMore { width: 34px; height: ${ctlH - 4}px; border-radius: 9px; }
.kbCandMoreT { font-size: 18px; }
.kbDel { width: 44px; height: ${ctlH}px; }
.kbRow { left: ${kbL}px; width: ${rowW}px; height: ${keyH}px; }
.kbRow1 { top: ${row1}px; }
.kbRow2 { top: ${row2}px; }
.kbRow3 { top: ${row3}px; }
.kbRow4 { top: ${spaceTop}px; height: ${spaceH}px; }
.kbKey { width: ${keyW}px; height: ${keyH}px; margin-left: 0px; margin-right: 0px; line-height: ${keyH}px; font-size: ${I.keyFs}px; border-radius: 9px; }
.kbSpace { width: ${spaceW}px; height: ${spaceH}px; margin-left: 0px; margin-right: 8px; line-height: ${spaceH}px; font-size: 15px; border-radius: 10px; }
.kbDone { width: ${doneW}px; height: ${spaceH}px; margin-left: 0px; line-height: ${spaceH}px; font-size: 15px; border-radius: 10px; }
.kbCandPanel { left: ${panelL}px; top: ${panelTop}px; width: ${panelW}px; height: ${panelH}px; border-radius: 14px; }
.kbCandPScroll { left: 2px; top: 2px; width: ${panelW - 4}px; height: ${panelH - 4}px; }
.kbCandPGrid { width: ${panelW - 8}px; }
.kbCandP { width: ${candP}px; height: 34px; line-height: 34px; font-size: 18px; }
`
}

/** 窄屏键盘的尺寸覆盖：组件样式独立编译，必须写进 InputMethod.ux 自己的 <style> */
function injectInputCss(inputPath, profile) {
  const L = computeLayout(profile)
  const css = L.narrow ? narrowCss(profile, L) : circleInputCss(profile, L)
  if (!css) return
  const text = fs.readFileSync(inputPath, 'utf8')
  const idx = text.lastIndexOf('</style>')
  if (idx < 0) throw new Error('InputMethod.ux 找不到 </style>')
  fs.writeFileSync(inputPath, text.slice(0, idx) + css + text.slice(idx))
}

/** 把 profile 的 CSS 舞台覆盖追加到 home.ux 现有 <style> 末尾（不新增 style 块，避免编译器限制） */
export function injectHomeCss(homePath, profile) {
  const L = computeLayout(profile)
  let css = `\n/* lx-profile: ${profile.id} ${profile.screen.w}x${profile.screen.h} scale=${L.s} offset=${L.x},0 */\n.page { width: ${profile.screen.w}px; height: ${profile.screen.h}px; }\n.stage { left: ${L.x}px; top: 0px; transform: scale(${L.s}); }\n`
  const ct = profile.controls
  // 圆屏的播放控制键在 circleCss 里按 432×432 画布统一给出，这里不再重复输出
  if (ct && !(L.circle && !L.narrow)) {
    const r = Number(ct.ring) || 60
    const sideH = Number(ct.sideH) || r
    const bottomH = Number(ct.bottomH) || 60
    css += `/* 播放页控制键（设计坐标，乘以 stage.scale 即物理像素） */\n`
      + `.nCtrl { top: ${L.ctrlTop}px; height: ${sideH}px; }\n`
      + `.nSide { width: ${ct.sideW}px; height: ${sideH}px; margin-left: ${ct.sideGap}px; margin-right: ${ct.sideGap}px; }\n`
      + `.nSideIc { width: ${ct.sideIcon}px; height: ${ct.sideIcon}px; }\n`
      + `.nRing { width: ${r}px; height: ${r}px; border-radius: ${Math.round(r / 2)}px; border: ${ct.ringBorder}px solid #4DAF7C; }\n`
      + `.nPlayIc { width: ${ct.play}px; height: ${ct.play}px; }\n`
      + `.nBottom { top: ${ct.bottomTop}px; height: ${bottomH}px; }\n`
      + `.nBotBtn { width: ${ct.botBtnW}px; height: ${ct.botBtnH}px; margin-left: ${ct.botGap}px; margin-right: ${ct.botGap}px; }\n`
      + `.nBotIc { width: ${ct.botIcon}px; height: ${ct.botIcon}px; }\n`
  }
  if (L.circle && !L.narrow) {
    // 圆屏：整块画布改为 432×432，所有铺满层都跟着改高，避免残留 514 高度的旧底板
    css += `.stage, .view, .pBg, .pScrim, .confirmMask, .lySetMask { height: ${L.canvasH}px; }\n`
    css += circleCss(profile, L)
  }
  if (L.narrow) css += narrowCss(profile, L)
  let text = fs.readFileSync(homePath, 'utf8')
  const idx = text.lastIndexOf('</style>')
  if (idx < 0) throw new Error('home.ux 找不到 </style>')
  text = text.slice(0, idx) + css + text.slice(idx)
  fs.writeFileSync(homePath, text)
}

export function writeLayoutJs(outDir, profile) {
  const st = profile.stage || {}
  const L = computeLayout(profile)
  const C = circleCfg(profile)
  const rc = C && !L.narrow
  const colW = rc ? C.colW : L.cw
  const listTop = rc ? C.contentTop : 92
  const listH = rc ? C.listBottom - listTop : 410
  const xferTop = rc ? 192 : 196
  const xferH = rc ? C.listBottom - xferTop : 306
  const searchTop = rc ? 152 : 178
  const searchH = rc ? C.listBottom - searchTop : 300
  const kbH = L.kbArc ? 304 : (rc ? C.ime.rootH : 204)
  const ui = {
    cw: L.cw, left: L.left, narrow: L.narrow, kbArc: L.kbArc,
    kbCircle: rc, kbH: kbH,
    art: L.art, artTop: L.artTop, barTop: L.barTop,
    barW: L.narrow ? L.cw : (rc ? colW : 376),
    xferBarW: L.narrow ? L.cw - 24 : (rc ? colW - 24 : 356),
    lyricW: L.narrow ? L.cw : (rc ? colW : 372),
    gainTop: rc ? 300 : (L.narrow ? 296 : 370),
    lyricH: L.lyricH, lyricFont: L.lyricFont, lyricPitch: L.lyricPitch,
    lyricSubFont: L.lyricSubFont, lyricSubPitch: L.lyricSubPitch,
    listTop: listTop, listH: listH,
    listTopXfer: xferTop, listHXfer: xferH,
    favListTop: listTop, favListH: listH,
    searchListTop: searchTop, searchListH: searchH,
    plRowW: rc ? colW : (L.narrow ? L.cw : 396),
    plHitW: rc ? 248 : (L.narrow ? Math.max(90, L.cw - 88) : 300),
    plMainW: rc ? 210 : (L.narrow ? Math.max(40, L.cw - 138) : 250)
  }
  const body = `/**
 * 设备 profile 布局常量 —— 由 tools/apply-profile.mjs 按 profiles/${profile.id}.json 生成，勿手改。
 * 源码基线为 rw432（432×514）；其余机型在构建副本里生成各自的常量。
 */
export const PROFILE = ${JSON.stringify(profile.id)}
export const SCREEN = ${JSON.stringify(profile.screen)}
export const STAGE = ${JSON.stringify({ scale: Number(st.scale) || 1, x: Number(st.x) || 0, y: Number(st.y) || 0 })}
export const UI = ${JSON.stringify(ui)}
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
  injectInputCss(path.join(outDir, 'src', 'components', 'InputMethod', 'InputMethod.ux'), profile)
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
