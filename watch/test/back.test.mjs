import assert from 'node:assert'
import { resolveBack, isBackSwipe } from '../src/utils/back.js'

const base = {
  view: 'player',
  lyricOn: false,
  delConfirm: false,
  diagShow: false,
  hasNow: true,
  viewBeforeSync: ''
}

/* ---------------- resolveBack：每一层都回对上一级 ---------------- */
assert.deepEqual(resolveBack({ ...base, view: 'list', delConfirm: true }), { act: 'del' })
// 浮层优先于页面层级：删除确认在「全部歌单」上弹出时，先关确认而不是回播放页
assert.deepEqual(resolveBack({ ...base, view: 'menu', delConfirm: true }), { act: 'del' })

assert.deepEqual(resolveBack({ ...base, view: 'list' }), { act: 'view', view: 'menu' })
assert.deepEqual(resolveBack({ ...base, view: 'fav' }), { act: 'view', view: 'menu' })
assert.deepEqual(resolveBack({ ...base, view: 'queue' }), { act: 'view', view: 'menu' })
assert.deepEqual(resolveBack({ ...base, view: 'settings' }), { act: 'view', view: 'menu' })
// 搜索音乐：回「全部歌单」；键盘开着时先收键盘（还在搜索页），再返回才走
assert.deepEqual(resolveBack({ ...base, view: 'search' }), { act: 'view', view: 'menu' })
assert.deepEqual(resolveBack({ ...base, view: 'search', kbOn: false }), { act: 'view', view: 'menu' })
assert.deepEqual(resolveBack({ ...base, view: 'search', kbOn: true }), { act: 'kb' })
assert.deepEqual(resolveBack({ ...base, view: 'playlists' }), { act: 'view', view: 'menu' })
assert.deepEqual(resolveBack({ ...base, view: 'pledit' }), { act: 'view', view: 'playlists' })
assert.deepEqual(resolveBack({ ...base, view: 'pledit', plKbOn: true }), { act: 'kb' })
assert.deepEqual(resolveBack({ ...base, view: 'playlists', plActionOn: true }), { act: 'pl_action' })
assert.deepEqual(resolveBack({ ...base, view: 'playlists', plDelConfirm: true }), { act: 'pl_del' })
assert.deepEqual(resolveBack({ ...base, view: 'playlists', plPickOn: true }), { act: 'pl_pick' })
assert.deepEqual(resolveBack({ ...base, view: 'pldetail' }), { act: 'view', view: 'playlists' })
assert.deepEqual(resolveBack({ ...base, view: 'pldetail', plPickOn: true }), { act: 'pl_pick' })
assert.deepEqual(resolveBack({ ...base, view: 'menu' }), { act: 'view', view: 'player' })
assert.deepEqual(resolveBack({ ...base, view: 'volume' }), { act: 'view', view: 'player' })

// 歌词本回封面
assert.deepEqual(resolveBack({ ...base, view: 'player', lyricOn: true }), { act: 'lyric' })
// 首页播放页：交还系统
assert.deepEqual(resolveBack({ ...base, view: 'player' }), { act: 'exit' })
assert.deepEqual(resolveBack(null), { act: 'exit' })

// 同步页：回来源页，并且告诉调用方「这一轮别再自动跳回同步页」
assert.deepEqual(
  resolveBack({ ...base, view: 'sync', viewBeforeSync: 'fav' }),
  { act: 'view', view: 'fav', dismissSync: true }
)
// 来源页丢了就按有没有正在播放的歌兜底
assert.deepEqual(
  resolveBack({ ...base, view: 'sync', viewBeforeSync: '' }),
  { act: 'view', view: 'player', dismissSync: true }
)
assert.deepEqual(
  resolveBack({ ...base, view: 'sync', hasNow: false }),
  { act: 'view', view: 'list', dismissSync: true }
)
// 来源页本身就是 sync（异常数据）不能原地打转
assert.deepEqual(
  resolveBack({ ...base, view: 'sync', viewBeforeSync: 'sync', hasNow: false }),
  { act: 'view', view: 'list', dismissSync: true }
)

// 直连下载全屏进度页：回来源页，并告诉调用方「这一轮下载别再自动弹回下载页」
assert.deepEqual(
  resolveBack({ ...base, view: 'dl', viewBeforeDl: 'fav' }),
  { act: 'view', view: 'fav', dismissDl: true }
)
assert.deepEqual(
  resolveBack({ ...base, view: 'dl', viewBeforeDl: '' }),
  { act: 'view', view: 'player', dismissDl: true }
)
assert.deepEqual(
  resolveBack({ ...base, view: 'dl', viewBeforeDl: 'dl', hasNow: false }),
  { act: 'view', view: 'list', dismissDl: true }
)
// 来源页不可能同时是 sync：异常数据也不能原地打转
assert.deepEqual(
  resolveBack({ ...base, view: 'dl', viewBeforeDl: 'sync' }),
  { act: 'view', view: 'player', dismissDl: true }
)

/* ---------------- isBackSwipe：别把滚动/点击当返回 ---------------- */
assert.equal(isBackSwipe(200, 5, 300), true, '标准右滑要算返回')
assert.equal(isBackSwipe(70, 0, 400), true, '刚好到阈值也算')
assert.equal(isBackSwipe(69, 0, 300), false, '位移不够不算')
assert.equal(isBackSwipe(-200, 0, 300), false, '左滑不算')
assert.equal(isBackSwipe(100, 90, 300), false, '纵向太大（滚动）不算')
assert.equal(isBackSwipe(200, 0, 900), false, '太慢不算（是在拖，不是划）')
assert.equal(isBackSwipe(90, 80, 300), false, '斜着划不算')
assert.equal(isBackSwipe(0, 0, 50), false, '点击不算')
assert.equal(isBackSwipe(300, 30, 280), true, '带点抖动的大右滑仍算')

console.log('ALL PASS back.js')
