/**
 * 手表本地歌单：数据层（纯函数，便于 node 单测）。
 *
 * 存储结构（playlists.json）：
 *   { ver: 1, lists: [{ id, name, createdAt, updatedAt, sids: ['lx...', ...] }] }
 * 只存本地歌库条目的 sid 引用，不复制音频；歌单名最长 20 字，最多 50 个歌单、每个歌单最多 500 首。
 * 所有修改函数都返回新 state（不原地改入参），并带 ok / err 方便界面提示。
 */
export const PLAYLIST_VER = 1
export const MAX_NAME_LEN = 20
export const MAX_PLAYLISTS = 50
export const MAX_SONGS_PER_LIST = 500

/** 歌单名清理：去首尾空白、连续空白压成一个空格 */
export function cleanName(name) {
  return String(name == null ? '' : name).replace(/\s+/g, ' ').trim()
}

/** 检查歌单名，返回错误文案；合法返回 '' */
export function nameError(name) {
  const n = cleanName(name)
  if (!n) return '请输入歌单名称'
  if (n.length > MAX_NAME_LEN) return `歌单名称最多 ${MAX_NAME_LEN} 个字`
  return ''
}

/** 生成不和已有歌单冲突的短 id：p + 时间 base36 + 3 位随机 */
export function genId(existingIds, now, rand) {
  const used = existingIds && typeof existingIds.has === 'function'
    ? existingIds
    : new Set(Array.isArray(existingIds) ? existingIds : [])
  const t = Number.isFinite(now) ? now : Date.now()
  const r = typeof rand === 'function' ? rand : Math.random
  for (let i = 0; i < 20; i++) {
    const tail = Math.floor(r() * 36 * 36 * 36).toString(36).padStart(3, '0')
    const id = 'p' + Math.max(0, Math.floor(t)).toString(36) + tail
    if (!used.has(id)) return id
  }
  return 'p' + Math.max(0, Math.floor(t)).toString(36) + Date.now().toString(36)
}

function freshState() {
  return { ver: PLAYLIST_VER, lists: [] }
}

function copyState(state) {
  const lists = Array.isArray(state && state.lists) ? state.lists : []
  return {
    ver: PLAYLIST_VER,
    lists: lists.map((p) => ({
      id: p.id,
      name: p.name,
      createdAt: p.createdAt || 0,
      updatedAt: p.updatedAt || p.createdAt || 0,
      sids: Array.isArray(p.sids) ? p.sids.slice() : []
    }))
  }
}

/** 把盘上的 JSON / 旧数据 / 脏数据整理成合法 state（非法条目丢弃，重复 id 重新生成） */
export function normalizeState(raw) {
  let src = raw
  if (typeof raw === 'string') {
    try { src = JSON.parse(raw) } catch { src = null }
  }
  const arr = src && Array.isArray(src.lists) ? src.lists : (Array.isArray(src) ? src : [])
  const out = freshState()
  const usedIds = new Set()
  for (let i = 0; i < arr.length && out.lists.length < MAX_PLAYLISTS; i++) {
    const it = arr[i]
    if (!it || typeof it !== 'object') continue
    let name = cleanName(it.name)
    if (!name) name = '未命名歌单'
    if (name.length > MAX_NAME_LEN) name = name.slice(0, MAX_NAME_LEN)
    let id = String(it.id || '').trim()
    if (!id || usedIds.has(id)) id = genId(usedIds)
    usedIds.add(id)
    const seen = new Set()
    const sids = []
    const rawSids = Array.isArray(it.sids) ? it.sids : []
    for (let j = 0; j < rawSids.length && sids.length < MAX_SONGS_PER_LIST; j++) {
      const sid = String(rawSids[j] || '').trim()
      if (!sid || seen.has(sid)) continue
      seen.add(sid)
      sids.push(sid)
    }
    const createdAt = Number(it.createdAt) || 0
    out.lists.push({ id, name, createdAt, updatedAt: Number(it.updatedAt) || createdAt, sids })
  }
  return out
}

/** 新建歌单。返回 { ok, state, playlist, err } */
export function createPlaylist(state, name, opts = {}) {
  const base = copyState(normalizeState(state))
  const err = nameError(name)
  if (err) return { ok: false, state: base, err }
  if (base.lists.length >= MAX_PLAYLISTS) return { ok: false, state: base, err: `最多只能创建 ${MAX_PLAYLISTS} 个歌单` }
  const now = Number.isFinite(opts.now) ? opts.now : Date.now()
  const id = genId(new Set(base.lists.map((p) => p.id)), now, opts.rand)
  const p = { id, name: cleanName(name), createdAt: now, updatedAt: now, sids: [] }
  base.lists.push(p)
  return { ok: true, state: base, playlist: p, err: '' }
}

/** 重命名歌单。返回 { ok, state, err } */
export function renamePlaylist(state, id, name) {
  const base = copyState(normalizeState(state))
  const err = nameError(name)
  if (err) return { ok: false, state: base, err }
  const p = base.lists.find((x) => x.id === id)
  if (!p) return { ok: false, state: base, err: '歌单不存在' }
  const next = cleanName(name)
  if (p.name === next) return { ok: true, state: base, err: '' }
  p.name = next
  p.updatedAt = Date.now()
  return { ok: true, state: base, err: '' }
}

/** 删除歌单（只删歌单，不动本地歌曲文件）。返回 { ok, state, err } */
export function deletePlaylist(state, id) {
  const base = copyState(normalizeState(state))
  const idx = base.lists.findIndex((x) => x.id === id)
  if (idx < 0) return { ok: false, state: base, err: '歌单不存在' }
  base.lists.splice(idx, 1)
  return { ok: true, state: base, err: '' }
}

/** 往歌单里加歌（按 sid 去重，忽略空值）。返回 { ok, state, added, err } */
export function addSongs(state, id, sids) {
  const base = copyState(normalizeState(state))
  const p = base.lists.find((x) => x.id === id)
  if (!p) return { ok: false, state: base, added: 0, err: '歌单不存在' }
  const seen = new Set(p.sids)
  let added = 0
  const arr = Array.isArray(sids) ? sids : [sids]
  for (let i = 0; i < arr.length; i++) {
    const sid = String(arr[i] || '').trim()
    if (!sid || seen.has(sid) || p.sids.length >= MAX_SONGS_PER_LIST) continue
    seen.add(sid)
    p.sids.push(sid)
    added++
  }
  if (added) p.updatedAt = Date.now()
  return { ok: true, state: base, added, err: '' }
}

/** 从歌单里移除一首歌。返回 { ok, state, removed, err } */
export function removeSong(state, id, sid) {
  const base = copyState(normalizeState(state))
  const p = base.lists.find((x) => x.id === id)
  if (!p) return { ok: false, state: base, removed: false, err: '歌单不存在' }
  const idx = p.sids.indexOf(String(sid || ''))
  if (idx < 0) return { ok: true, state: base, removed: false, err: '' }
  p.sids.splice(idx, 1)
  p.updatedAt = Date.now()
  return { ok: true, state: base, removed: true, err: '' }
}

/** 删除本地歌曲时，把所有歌单里的该 sid 引用一并清掉。返回 { state, removed } */
export function removeSongFromAll(state, sid) {
  const base = copyState(normalizeState(state))
  const target = String(sid || '')
  let removed = 0
  if (!target) return { state: base, removed }
  for (let i = 0; i < base.lists.length; i++) {
    const p = base.lists[i]
    const before = p.sids.length
    p.sids = p.sids.filter((x) => x !== target)
    if (p.sids.length !== before) {
      removed += before - p.sids.length
      p.updatedAt = Date.now()
    }
  }
  return { state: base, removed }
}

/** 本地歌曲被删/歌库加载完成后，清理所有歌单里已不存在的 sid 引用。返回 { state, removed } */
export function pruneMissingSids(state, validSids) {
  const base = copyState(normalizeState(state))
  const valid = validSids && typeof validSids.has === 'function' ? validSids : new Set(Array.isArray(validSids) ? validSids : [])
  let removed = 0
  for (let i = 0; i < base.lists.length; i++) {
    const p = base.lists[i]
    const before = p.sids.length
    p.sids = p.sids.filter((sid) => valid.has(sid))
    if (p.sids.length !== before) {
      removed += before - p.sids.length
      p.updatedAt = Date.now()
    }
  }
  return { state: base, removed }
}

/** 把 state 转成界面用的摘要数组（不暴露内部 sids 改动） */
export function playlistSummaries(state) {
  const lists = state && Array.isArray(state.lists) ? state.lists : []
  return lists.map((p) => {
    const count = Array.isArray(p.sids) ? p.sids.length : 0
    return {
      id: p.id,
      name: p.name,
      count,
      countText: count ? `${count} 首歌曲` : '还没有歌曲'
    }
  })
}
