/**
 * 返回一级该去哪：纯函数，home.ux 的返回手势/返回键/页内返回按钮共用，
 * 逻辑放在这里是为了能在 node 里直接跑单测（见 test/back.test.mjs）。
 *
 * 页面层级（仿网易云手表端）：
 *   player（首页播放）→ menu（全部歌单）→ list（本地歌曲）/ fav（我喜欢）/ search（搜索音乐）
 * 叠在页面上的临时层：删除确认 / 音量页 / 播放页里的歌词本 / 传输中的同步页 / 直连下载全屏进度页 / 搜索页弹出输入法键盘。
 *
 * 返回值的 act：
 *   'del'   关掉删除确认
 *   'lyric' 歌词本回封面
 *   'kb'    收起搜索页的输入法键盘（还在搜索页）
 *   'view'  切到 view 指定的页面（dismissSync / dismissDl=true 表示这一轮传输 / 直连下载别再自动跳回对应页面）
 *   'exit'  已经在首页播放页，交还系统（退到表盘）
 */
export function resolveBack(st) {
  if (!st) return { act: 'exit' }
  if (st.plDelConfirm) return { act: 'pl_del' }
  if (st.plActionOn) return { act: 'pl_action' }
  if (st.plPickOn) return { act: 'pl_pick' }
  if (st.delConfirm) return { act: 'del' }
  if (st.view === 'sync') {
    const back = (st.viewBeforeSync && st.viewBeforeSync !== 'sync') ? st.viewBeforeSync : ''
    return {
      act: 'view',
      view: back || (st.hasNow ? 'player' : 'list'),
      dismissSync: true
    }
  }
  if (st.view === 'dl') {
    // 直连下载全屏进度页：返回只离开页面，下载继续在后台跑（dismissDl 让它别再自动弹回来）
    const back = (st.viewBeforeDl && st.viewBeforeDl !== 'dl' && st.viewBeforeDl !== 'sync') ? st.viewBeforeDl : ''
    return {
      act: 'view',
      view: back || (st.hasNow ? 'player' : 'list'),
      dismissDl: true
    }
  }
  if (st.view === 'volume') return { act: 'view', view: 'player' }
  if (st.view === 'search') {
    // 键盘开着先收键盘（还在搜索页），再返回才回「全部歌单」
    if (st.kbOn) return { act: 'kb' }
    return { act: 'view', view: 'menu' }
  }
  if (st.view === 'pledit') {
    // 歌单名称编辑页：键盘开着先收键盘，再返回才回「我的歌单」
    if (st.plKbOn) return { act: 'kb' }
    return { act: 'view', view: 'playlists' }
  }
  if (st.view === 'pldetail') return { act: 'view', view: 'playlists' }
  if (st.view === 'playlists' || st.view === 'list' || st.view === 'fav' || st.view === 'queue' || st.view === 'settings') return { act: 'view', view: 'menu' }
  if (st.view === 'menu') return { act: 'view', view: 'player' }
  if (st.view === 'player' && st.lyricOn) return { act: 'lyric' }
  return { act: 'exit' }
}

/**
 * 一次触摸（按下 → 抬起）算不算「右滑返回」。
 * 只在横向位移够长、纵向几乎没有动、而且够快时才算，避免把列表纵向滚动、
 * 音量 ±、行点击误判成返回。
 * @param {number} dx 横向位移（右为正）
 * @param {number} dy 纵向位移
 * @param {number} dt 耗时（毫秒）
 */
export function isBackSwipe(dx, dy, dt) {
  if (!(dx >= 70)) return false
  if (Math.abs(dy) > 60) return false
  if (!(dt >= 0) || dt > 600) return false
  // 必须是横向为主，斜着划不算
  return dx > Math.abs(dy) * 1.2
}
