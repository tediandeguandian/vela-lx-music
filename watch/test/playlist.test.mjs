// 手表本地歌单数据层回归测试（src/utils/playlist.js）
import assert from 'node:assert'
import {
  PLAYLIST_VER, MAX_NAME_LEN, MAX_PLAYLISTS, MAX_SONGS_PER_LIST,
  cleanName, nameError, genId, normalizeState, createPlaylist,
  renamePlaylist, deletePlaylist, addSongs, removeSong, removeSongFromAll, pruneMissingSids, playlistSummaries
} from '../src/utils/playlist.js'

/* ---------- 名字校验 / 清理 ---------- */
assert.equal(cleanName('  我的   歌单  '), '我的 歌单')
assert.equal(nameError('   '), '请输入歌单名称')
assert.equal(nameError('a'.repeat(MAX_NAME_LEN + 1)), `歌单名称最多 ${MAX_NAME_LEN} 个字`)
assert.equal(nameError('通勤'), '')

/* ---------- id 生成：不重复、合法字符 ---------- */
const used = new Set(['pabc'])
const id1 = genId(used, 1000, () => 0.5)
assert.ok(/^p[a-z0-9]+$/.test(id1))
assert.equal(used.has(id1), false)
used.add(id1)
assert.notEqual(genId(used, 1000, () => 0.5), id1, '已用过的 id 要跳开')

/* ---------- 脏数据整理 ---------- */
const dirty = normalizeState(JSON.stringify({
  lists: [
    null,
    { id: 'a', name: '   ', sids: ['lx1', 'lx1', '', 2] },
    { id: 'a', name: '很长的歌单名字很长的歌单名字很长的歌单名字', sids: 'bad' },
    'oops'
  ]
}))
assert.equal(dirty.ver, PLAYLIST_VER)
assert.equal(dirty.lists.length, 2)
assert.equal(dirty.lists[0].name, '未命名歌单')
assert.deepEqual(dirty.lists[0].sids, ['lx1', '2'])
assert.notEqual(dirty.lists[0].id, dirty.lists[1].id, '重复 id 要重新生成')
assert.equal(dirty.lists[1].name.length, MAX_NAME_LEN)
assert.deepEqual(normalizeState('not json').lists, [])

/* ---------- 新建 / 重命名 / 删除 ---------- */
let st = normalizeState('')
const c1 = createPlaylist(st, '  通勤  ', { now: 5000, rand: () => 0.25 })
assert.equal(c1.ok, true)
assert.equal(c1.playlist.name, '通勤')
assert.equal(c1.playlist.createdAt, 5000)
assert.deepEqual(c1.playlist.sids, [])
st = c1.state
assert.equal(createPlaylist(st, '   ').ok, false)
assert.equal(createPlaylist(st, 'x'.repeat(MAX_NAME_LEN + 1)).ok, false)
const c2 = createPlaylist(st, '睡前', { now: 5000, rand: () => 0.25 })
assert.equal(c2.ok, true)
assert.notEqual(c2.playlist.id, c1.playlist.id, '同一毫秒新建也不能撞 id')
st = c2.state

const r1 = renamePlaylist(st, c1.playlist.id, '开车')
assert.equal(r1.ok, true)
assert.equal(r1.state.lists[0].name, '开车')
assert.equal(st.lists[0].name, '通勤', '修改不能原地改旧 state')
assert.equal(renamePlaylist(st, 'missing', 'x').ok, false)

const d1 = deletePlaylist(st, c2.playlist.id)
assert.equal(d1.ok, true)
assert.equal(d1.state.lists.length, 1)
assert.equal(deletePlaylist(st, 'missing').ok, false)

/* ---------- 歌单容量上限 ---------- */
let many = normalizeState('')
for (let i = 0; i < MAX_PLAYLISTS; i++) many = createPlaylist(many, '歌单' + i, { now: 100 + i, rand: () => 0.1 }).state
assert.equal(many.lists.length, MAX_PLAYLISTS)
assert.equal(createPlaylist(many, '超出').ok, false)

/* ---------- 增删歌曲 / 去重 / 上限 ---------- */
let s2 = normalizeState('')
const one = createPlaylist(s2, '测试', { now: 1, rand: () => 0.2 })
s2 = one.state
const pid = one.playlist.id
let a = addSongs(s2, pid, ['lx1', 'lx2', 'lx1', '', 'lx3'])
assert.equal(a.ok, true)
assert.equal(a.added, 3)
assert.deepEqual(a.state.lists[0].sids, ['lx1', 'lx2', 'lx3'])
assert.equal(addSongs(s2, 'missing', ['lx1']).ok, false)

let rm = removeSong(a.state, pid, 'lx2')
assert.equal(rm.removed, true)
assert.deepEqual(rm.state.lists[0].sids, ['lx1', 'lx3'])
assert.equal(removeSong(a.state, pid, 'nope').removed, false)

let all = removeSongFromAll(rm.state, 'lx1')
assert.equal(all.removed, 1)
assert.deepEqual(all.state.lists[0].sids, ['lx3'])

// 单歌单 500 首上限
let big = one.state
const ids = []
for (let i = 0; i < MAX_SONGS_PER_LIST + 5; i++) ids.push('s' + i)
big = addSongs(big, pid, ids).state
assert.equal(big.lists[0].sids.length, MAX_SONGS_PER_LIST)

/* ---------- 歌库变化清理 ---------- */
let pr = createPlaylist(one.state, '清理测试', { now: 2, rand: () => 0.3 })
const prId = pr.playlist.id
let prState = addSongs(pr.state, prId, ['lx1', 'lx2', 'lx3']).state
const pruned = pruneMissingSids(prState, new Set(['lx1', 'lx3']))
assert.equal(pruned.removed, 1)
assert.deepEqual(pruned.state.lists[1].sids, ['lx1', 'lx3'])
assert.equal(pruneMissingSids(prState, new Set(['lx1', 'lx2', 'lx3'])).removed, 0)

/* ---------- 界面摘要 ---------- */
const sum = playlistSummaries(a.state)
assert.equal(sum[0].count, 3)
assert.equal(sum[0].countText, '3 首歌曲')
assert.equal(playlistSummaries(one.state)[0].countText, '还没有歌曲')

console.log('ALL PASS playlist.js')
