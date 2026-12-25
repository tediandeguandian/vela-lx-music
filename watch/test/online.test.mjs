// online.js（手机端收藏 / 实时播放 / 下载）的协议回归测试：
//   1) requestLove → 发 online_love，收到 online_love_res 后 state.love 更新并通知订阅者
//   2) getUrl → 发 online_url，回包 online_url_res 后回调拿到 url；取不到 url 时回调 err
//   3) push → 发 online_send；超时/请求失败只影响状态，不崩
// 运行：node test/online.test.mjs
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcDir = path.join(here, '..', 'src', 'utils')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxwatch-online-'))

// online.js 只依赖 receiver.js 的 sendRaw / onRaw：这里换成可观测的桩
fs.writeFileSync(path.join(tmp, 'receiver.js'), `
const sent = []
const listeners = []
export function sendRaw(obj) { sent.push(obj); return true }
export function onRaw(cb) { listeners.push(cb); return () => { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1) } }
export function __sent() { return sent }
export function __dispatch(msg) { for (const cb of listeners.slice()) cb(msg) }
export function __listenerCount() { return listeners.length }
`)
fs.copyFileSync(path.join(srcDir, 'online.js'), path.join(tmp, 'online.js'))

const R = await import(pathToFileURL(path.join(tmp, 'receiver.js')).href)
const online = await import(pathToFileURL(path.join(tmp, 'online.js')).href)

const lastSent = () => R.__sent()[R.__sent().length - 1]
let notified = 0
const unsub = online.subscribe(() => { notified++ })

/* ---------- 1) 手机端收藏 ---------- */
online.init()
assert.equal(R.__listenerCount(), 1, 'init 只挂一个 onRaw 监听')
assert.equal(online.getState().love.length, 0)

online.requestLove()
assert.equal(lastSent().type, 'online_love', 'requestLove 要发 online_love')
assert.equal(lastSent().app, 'lx-watch')
assert.equal(online.getState().loveBusy, true)

const items = [
  { id: 'wy_1', name: '歌一', singer: '歌手甲', source: 'wy', interval: '03:55', sid: 'lxabc' },
  { id: 'kw_2', name: '歌二', singer: '歌手乙', source: 'kw', interval: '04:01', sid: 'lxdef' },
]
R.__dispatch({ app: 'lx-watch', type: 'online_love_res', items, total: 5 })
let st = online.getState()
assert.equal(st.love.length, 2)
assert.equal(st.love[0].sid, 'lxabc')
assert.equal(st.loveTotal, 5)
assert.equal(st.loveBusy, false)
assert.equal(st.loveErr, '')
assert.ok(notified > 0, '收藏到了要通知订阅者')
console.log('PASS 手机端收藏：在线请求 / 回包存 state / 通知订阅者')

/* ---------- 2) 实时播放取直链 ---------- */
let got = null
online.getUrl({ id: 'wy_1', source: 'wy' }, (url, err) => { got = { url, err } })
assert.equal(lastSent().type, 'online_url')
assert.equal(lastSent().id, 'wy_1')
assert.equal(lastSent().source, 'wy')
assert.equal(online.getState().playingId, 'wy_1')

R.__dispatch({ app: 'lx-watch', type: 'online_url_res', id: 'wy_1', url: 'http://example.com/a.mp3', ext: 'mp3' })
assert.ok(got && got.url === 'http://example.com/a.mp3' && got.err === '', '拿到直链要回调 url')
assert.equal(got.meta, null, '直链回包本身不带封面/歌词')
assert.equal(online.getState().playingId, '')

// ③ 封面/歌词后补帧 online_meta：只进内存 state，通知订阅者，不影响已拿到的直链
const n0 = notified
R.__dispatch({ app: 'lx-watch', type: 'online_meta', id: 'wy_1', picUrl: 'https://pic.example/a.jpg', lyric: '[00:01.00]hi' })
const meta = online.getState().meta
assert.ok(meta && meta.id === 'wy_1' && meta.picUrl === 'https://pic.example/a.jpg' && meta.lyric === '[00:01.00]hi' && meta.at > 0,
  'online_meta 要写入 state.meta，got=' + JSON.stringify(meta))
assert.ok(notified > n0, 'online_meta 要通知订阅者')

// 取不到直链：回调必须带 err（界面据此提示「可先下载到手表」）
let bad = null
online.getUrl({ id: 'kw_2', source: 'kw' }, (url, err) => { bad = { url, err } })
R.__dispatch({ app: 'lx-watch', type: 'online_url_res', id: 'kw_2', url: '', err: '没有版权' })
assert.ok(bad && bad.url === '' && bad.err === '没有版权', '拿不到直链要回调 err，got=' + JSON.stringify(bad))

// 没有 id 的条目不会发请求
let none = null
online.getUrl({}, (url, err) => { none = { url, err } })
assert.ok(none && none.url === '' && !!none.err)
console.log('PASS 实时播放取直链：online_url → online_url_res 回调 url / 失败带 err')

/* ---------- 3) 下载（请求手机把歌推到手表） ---------- */
online.push({ id: 'wy_1', source: 'wy' })
assert.equal(lastSent().type, 'online_send')
assert.equal(lastSent().id, 'wy_1')
assert.equal(online.getState().pushingId, 'wy_1')
R.__dispatch({ app: 'lx-watch', type: 'online_send_res', id: 'wy_1', ok: true })
assert.equal(online.getState().pushingId, '', '手机受理后清掉 pushingId')
console.log('PASS 下载请求：online_send → online_send_res')

/* ---------- 3.5) 路线 A：要下载直链（online_dl → online_dl_res） ---------- */
let dl = null
online.getDlInfo({ id: 'wy_1', source: 'wy' }, (info, err) => { dl = { info, err } })
assert.equal(lastSent().type, 'online_dl')
assert.equal(lastSent().id, 'wy_1')
assert.equal(lastSent().source, 'wy')
assert.equal(online.getState().playingId, '', '要下载直链不占用实时播放状态')
R.__dispatch({
  app: 'lx-watch',
  type: 'online_dl_res',
  id: 'wy_1',
  url: 'http://cdn.example/a.mp3',
  ext: 'mp3',
  picUrl: 'http://pic.example/a.jpg',
  lyric: '[00:00]hi'
})
assert.ok(dl && dl.err === '' && dl.info.url === 'http://cdn.example/a.mp3' && dl.info.ext === 'mp3' &&
  dl.info.picUrl === 'http://pic.example/a.jpg' && dl.info.lyric === '[00:00]hi',
  '下载直链要带 url/ext/picUrl/lyric，got=' + JSON.stringify(dl))
let dlBad = null
online.getDlInfo({ id: 'kw_2', source: 'kw' }, (info, err) => { dlBad = { info, err } })
R.__dispatch({ app: 'lx-watch', type: 'online_dl_res', id: 'kw_2', url: '', err: '没有版权' })
assert.ok(dlBad && dlBad.info === null && dlBad.err === '没有版权', '拿不到下载直链要回 info=null + err')
console.log('PASS 路线 A 下载直链：online_dl → online_dl_res 回调 {url,ext,picUrl,lyric} / 失败回 err')

/* ---------- 3.8) 搜索音乐：online_search → online_search_res（同一关键字/分页拼接/旧回包丢弃/超时兜底） ---------- */
assert.equal(online.getState().searchQ, '')
assert.equal(online.getState().searchBusy, false)
assert.equal(online.requestSearch('晴天', 1, false), true, '有关键字要发请求')
assert.equal(lastSent().type, 'online_search')
assert.equal(lastSent().q, '晴天')
assert.equal(lastSent().page, 1)
assert.equal(lastSent().source, 'all', '和手机端 App 内搜索一样走「全部音源」')
assert.equal(lastSent().app, 'lx-watch')
assert.equal(online.getState().searchBusy, true, '发出后进入忙碌态')
assert.equal(online.getState().searchItems.length, 0)

// 旧关键字的回包必须丢弃（用户已经改成新词）
R.__dispatch({ app: 'lx-watch', type: 'online_search_res', q: '旧词', items: [{ id: 'old_1', name: '旧歌' }] })
assert.equal(online.getState().searchBusy, true, '旧回包不能结束忙碌')
assert.equal(online.getState().searchItems.length, 0, '旧回包不能进结果')

const page1 = [
  { id: 'wy_1', name: '晴天', singer: '周杰伦', source: 'wy', interval: '04:29', sid: 'sidA' },
  { id: 'kw_2', name: '夜曲', singer: '周杰伦', source: 'kw', interval: '03:46', sid: 'sidB' }
]
R.__dispatch({ app: 'lx-watch', type: 'online_search_res', q: '晴天', items: page1 })
let sst = online.getState()
assert.equal(sst.searchBusy, false)
assert.equal(sst.searchQ, '晴天')
assert.equal(sst.searchItems.length, 2)
assert.equal(sst.searchItems[0].sid, 'sidA', '手机端回包要带 sid（手表判定已下载用）')
assert.equal(sst.searchHasMore, false, '不满一页没有下一页')
assert.equal(sst.searchErr, '')
assert.equal(online.searchMore(), false, '没有下一页时 searchMore 不发请求')

// 出错回包：err 透传，busy 结束，结果为空
assert.equal(online.requestSearch('夜曲', 1, false), true)
R.__dispatch({ app: 'lx-watch', type: 'online_search_res', q: '夜曲', items: [], err: '所有音源都没结果' })
sst = online.getState()
assert.equal(sst.searchBusy, false)
assert.equal(sst.searchErr, '所有音源都没结果')
assert.equal(sst.searchItems.length, 0)

// 空关键字：不发请求，本地报错
const sentBefore = R.__sent().length
assert.equal(online.requestSearch('   ', 1, false), false)
assert.equal(R.__sent().length, sentBefore, '空关键字不向手机发请求')
assert.equal(online.getState().searchErr, '请输入歌名或歌手')
assert.equal(online.getState().searchQ, '')

// 满一页 → 有下一页；加载更多把第 2 页拼在后面（请求期间旧结果保留）
const full = []
for (let i = 0; i < 20; i++) full.push({ id: 'p1_' + i, name: '歌' + i, singer: '手', source: 'wy', interval: '03:00', sid: 's' + i })
online.requestSearch('周杰伦', 1, false)
R.__dispatch({ app: 'lx-watch', type: 'online_search_res', q: '周杰伦', items: full })
assert.equal(online.getState().searchItems.length, 20)
assert.equal(online.getState().searchHasMore, true, '正好一页（20 首）认为可能还有下一页')
assert.equal(online.searchMore(), true, '有下一页时 searchMore 要发请求')
assert.equal(lastSent().type, 'online_search')
assert.equal(lastSent().q, '周杰伦')
assert.equal(lastSent().page, 2, '加载更多发第 2 页')
assert.equal(online.getState().searchItems.length, 20, '加载中旧结果不消失')
let snotify = notified
R.__dispatch({ app: 'lx-watch', type: 'online_search_res', q: '周杰伦', items: [{ id: 'p2_0', name: '第2页歌', singer: '手', source: 'wy', interval: '04:00', sid: 's20' }] })
sst = online.getState()
assert.equal(sst.searchItems.length, 21, '第 2 页拼在第 1 页后面')
assert.equal(sst.searchItems[20].id, 'p2_0')
assert.equal(sst.searchHasMore, false, '不满一页 → 到底了')
assert.equal(sst.searchPage, 2)
assert.ok(notified > snotify)

// 清空搜索：回初始态
online.clearSearch()
sst = online.getState()
assert.equal(sst.searchQ, '')
assert.equal(sst.searchItems.length, 0)
assert.equal(sst.searchHasMore, false)
assert.equal(sst.searchBusy, false)
assert.equal(sst.searchErr, '')
console.log('PASS 搜索音乐：online_search → online_search_res（关键字匹配/旧回包丢弃/分页拼接/空关键字/清空）')

/* ---------- 3b) 手机主动推直链 online_dl_push ---------- */
R.__dispatch({
  app: 'lx-watch', type: 'online_dl_push', pushId: 'p1', id: 'wy_1', sid: 'lxpush1',
  name: '晴天', singer: '周杰伦', source: 'wy', url: 'http://example.com/a.mp3', ext: 'mp3',
  picUrl: 'https://pic.example/a.jpg', lyric: '[00:01.00]hi'
})
assert.equal(lastSent().type, 'online_dl_push_ack', '收到推送要回 ack')
assert.equal(lastSent().pushId, 'p1')
let pst = online.getState().dlPush
assert.ok(pst && pst.at > 0, '要写入 state.dlPush')
assert.equal(pst.item.id, 'wy_1')
assert.equal(pst.item.sid, 'lxpush1')
assert.equal(pst.item.title, '晴天')
assert.equal(pst.info.url, 'http://example.com/a.mp3')
assert.equal(pst.info.picUrl, 'https://pic.example/a.jpg')
assert.equal(pst.err, '')
const pushAt1 = pst.at
// 同一 pushId 重发：只 ack，不再当作新任务（页面按 dlPush.at 变化触发下载）
const sentN = R.__sent().length
R.__dispatch({ app: 'lx-watch', type: 'online_dl_push', pushId: 'p1', id: 'wy_1', sid: 'lxpush1', name: '晴天', url: 'http://example.com/a.mp3' })
assert.equal(online.getState().dlPush.at, pushAt1, '重复 pushId 不刷新 dlPush.at')
assert.equal(R.__sent().length, sentN + 1, '重复 pushId 仍要回 ack')
// 取不到直链：err 非空，交给页面提示
R.__dispatch({ app: 'lx-watch', type: 'online_dl_push', pushId: 'p2', id: 'wy_1', sid: 'lxpush1', name: '晴天', url: '', err: '没有拿到下载地址' })
pst = online.getState().dlPush
assert.equal(pst.err, '没有拿到下载地址')
assert.equal(pst.info, null)
console.log('PASS 手机推送直链：online_dl_push → 回 ack / 写 state.dlPush / 同 pushId 去重')

/* ---------- 4) 陌生/无关消息不崩、不影响状态 ---------- */
R.__dispatch(null)
R.__dispatch({ type: 'online_url_res', id: 'unknown', url: 'x' })
R.__dispatch({ app: 'lx-watch', type: 'html' })
assert.equal(online.getState().love.length, 2)

unsub()
console.log('ALL PASS online.js')