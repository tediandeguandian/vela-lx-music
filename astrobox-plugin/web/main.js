import { connectAstroboxWeb } from "@astrobox/plugin-v5/web";

const $ = (id) => document.getElementById(id);
let web = null;
let webInitErr = "";
try {
  web = connectAstroboxWeb({ timeoutMs: 20000 });
} catch (e) {
  webInitErr = String(e?.message || e || "AstroBox Web SDK 初始化失败");
  setTimeout(() => {
    const st = $("searchStatus");
    if (st) st.textContent = `插件初始化失败：${webInitErr}`;
    const ds = $("deviceList");
    if (ds) ds.innerHTML = `<div class="empty err">插件初始化失败：${esc(webInitErr)}</div>`;
    const pill = $("statusText");
    if (pill) pill.textContent = "初始化失败";
  }, 0);
}

let state = { devices: [], registered: [], logs: [], source: "all", version: "" };
let busySearch = false;
let watchLibItems = [];
let watchLibSids = new Set();
let lastWatchLibAt = 0;

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function setStatus(text, tone = "") {
  const pill = $("statusPill");
  pill.className = "status-pill" + (tone ? ` ${tone}` : "");
  $("statusText").textContent = text;
}

function renderStatus() {
  const n = Array.isArray(state.devices) ? state.devices.length : 0;
  if (n > 0) setStatus(`已连接 ${n} 台手表`, "ok");
  else if (state.watchEnabled) setStatus("等待连接手表", "wait");
  else setStatus("插件就绪，可搜索", "ok");
}

function renderDevices() {
  const box = $("deviceList");
  const list = Array.isArray(state.devices) ? state.devices : [];
  if (!list.length) {
    box.innerHTML = state.watchEnabled
      ? `<div class="empty">还没检测到已连接的手表。请确认手表已连接后点击「刷新手表连接」。</div>`
      : `<div class="empty">请先在 AstroBox 连接手表，再点击「刷新手表连接」；未连接手表也可以直接搜索。</div>`;
    return;
  }
  box.innerHTML = list
    .map((d) => {
      const reg = (state.registered || []).includes(d.addr);
      return `<div class="device">
        <div class="device-icon" aria-hidden="true">⌚</div>
        <div class="device-meta">
          <strong>${esc(d.name || "已连接的手表")}</strong>
          <small>${esc(d.addr || "")}</small>
        </div>
        <span class="tag ${reg ? "tag-ok" : "tag-warn"}">${reg ? "可以接收手表消息" : "等待连接手表"}</span>
      </div>`;
    })
    .join("");
}

function renderLogs() {
  const list = Array.isArray(state.logs) ? state.logs : [];
  const box = $("logList");
  if (!list.length) {
    box.innerHTML = `<li class="muted">暂无记录</li>`;
    return;
  }
  box.innerHTML = list
    .map((l) => {
      const t = new Date(l.at || Date.now());
      const hh = String(t.getHours()).padStart(2, "0");
      const mm = String(t.getMinutes()).padStart(2, "0");
      const ss = String(t.getSeconds()).padStart(2, "0");
      return `<li class="log-item ${l.kind === "warn" ? "warn" : ""}"><time>${hh}:${mm}:${ss}</time><span>${esc(l.text)}</span></li>`;
    })
    .join("");
}

function applyState(next) {
  if (typeof next === "string") {
    try { next = JSON.parse(next); } catch { return; }
  }
  if (!next || typeof next !== "object") return;
  state = { ...state, ...next };
  if (state.version) $("pluginVersion").textContent = `v${state.version}`;
  renderStatus();
  renderDevices();
  renderLogs();
  if (next.watchLibAt && next.watchLibAt !== lastWatchLibAt) {
    lastWatchLibAt = next.watchLibAt;
    fetchWatchLibrary();
  }
  const sel = $("sourceSelect");
  if (state.source && sel.value !== state.source) sel.value = state.source;
}

async function request(method, payload = {}) {
  if (!web) throw new Error(webInitErr || "插件未连接到 AstroBox");
  try {
    const raw = await web.request(method, payload);
    if (typeof raw === "string") {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    return raw;
  } catch (e) {
    const msg = String(e?.message || e || "请求失败");
    // 只把真正的连接错误标成通信失败；业务错误（未连接手表、取不到播放地址等）原样展示
    if (/port|closed|disconnect|not connected|session|requires an embedded/i.test(msg)) {
      setStatus("插件通信失败，请重新打开插件", "err");
    } else if (/timeout/i.test(msg)) {
      setStatus("请求超时，请重试", "err");
    }
    throw e;
  }
}

async function refresh(showToast = false) {
  try {
    const r = await request("refresh");
    applyState(r);
    if (showToast) {
      const n = (r.devices || []).length;
      setStatus(n ? `已连接 ${n} 台手表` : "等待连接手表", n ? "ok" : "wait");
    }
  } catch (e) {
    $("deviceList").innerHTML = `<div class="empty err">读取状态失败：${esc(e?.message || e)}</div>`;
  }
}

function sourceLabel(s) {
  if (s === "kw") return "酷我音乐";
  if (s === "wy") return "网易云音乐";
  if (s === "kg") return "酷狗音乐";
  if (s === "tx") return "QQ音乐";
  if (s === "mg") return "咪咕音乐";
  return s ? String(s) : "未知来源";
}

let lastSearchData = null;

function renderResults(data) {
  lastSearchData = data;
  const box = $("resultList");
  const items = Array.isArray(data.items) ? data.items : [];
  if (!items.length) {
    box.innerHTML = "";
    if (data.err) $("searchStatus").textContent = data.err;
    else $("searchStatus").textContent = "没有搜到结果";
    return;
  }
  $("searchStatus").textContent = `${data.err ? data.err + "；" : ""}找到 ${items.length} / ${data.total || items.length} 首`;
  box.innerHTML = items
    .map(
      (it, i) => `<div class="result-item">
        <div class="result-index">${i + 1}</div>
        <div class="result-meta">
          <strong>${esc(it.name)}</strong>
          <small>${esc(it.singer)} · ${esc(it.interval || "--:--")}</small>
        </div>
        <span class="source-badge src-${esc(it.source)}">来源：${esc(sourceLabel(it.source))}</span>
        ${watchLibSids.has(String(it.sid)) ? `<button class="btn tiny" type="button" disabled>手表已有 ✓</button>` : `<button class="btn tiny primary" type="button" data-dl="1" data-sid="${esc(it.sid)}" data-id="${esc(it.id)}" data-source="${esc(it.source)}" data-name="${esc(it.name)}">下载到手表</button>`}
      </div>`
    )
    .join("");
}

async function testResolve(btn) {
  const box = $("resolveBox");
  const sid = btn.dataset.sid;
  const id = btn.dataset.id;
  const source = btn.dataset.source;
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = "查找中…";
  box.hidden = false;
  box.innerHTML = `<div class="muted">正在查找播放地址与封面/歌词…</div>`;
  try {
    const r = await request("resolve", { sid, id, source });
    if (!r.url) {
      box.innerHTML = `<div class="resolve-err">找不到播放地址：${esc(r.err || "暂时没有可用的播放地址")}</div>`;
    } else {
      const lyricInfo = r.lyric ? `已取到歌词 ${r.lyric.length} 字` : "未取到歌词";
      const picInfo = r.picUrl ? "已取到封面" : "未取到封面";
      box.innerHTML = `<div class="resolve-ok">
        <div class="resolve-row"><strong>播放地址</strong><code class="url">${esc(r.url)}</code></div>
        <div class="resolve-tags"><span>${esc(r.ext || "mp3")}</span><span>${picInfo}</span><span>${lyricInfo}</span></div>
      </div>`;
    }
  } catch (e) {
    box.innerHTML = `<div class="resolve-err">查找失败：${esc(e?.message || e)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = old || "查找播放地址";
  }
}

async function startSearch() {
  if (busySearch) return;
  const q = $("searchInput").value.trim();
  if (!q) {
    $("searchStatus").textContent = "请先输入歌名或歌手";
    return;
  }
  busySearch = true;
  const btn = $("searchBtn");
  btn.disabled = true;
  btn.textContent = "搜索中…";
  $("searchStatus").textContent = "正在搜索…";
  $("resultList").innerHTML = "";
  $("resolveBox").hidden = true;
  try {
    const source = $("sourceSelect").value || "all";
    const r = await request("search", { q, source });
    renderResults(r);
  } catch (e) {
    $("searchStatus").textContent = `搜索失败：${e?.message || e}`;
  } finally {
    busySearch = false;
    btn.disabled = false;
    btn.textContent = "搜索";
  }
}

$("searchForm").addEventListener("submit", (ev) => {
  ev.preventDefault();
  startSearch();
});
$("searchBtn").addEventListener("click", (ev) => {
  ev.preventDefault();
  startSearch();
});

async function fetchWatchLibrary() {
  try {
    const r = await request("watchLibrary");
    watchLibItems = Array.isArray(r.items) ? r.items : [];
    watchLibSids = new Set(watchLibItems.map((it) => String(it.sid || "")));
    renderWatchLibrary(r.total || watchLibItems.length);
    const q = $("searchInput").value.trim();
    if (q && $("resultList").children.length && lastSearchData) renderResults(lastSearchData);
  } catch {}
}

function renderWatchLibrary(total) {
  const box = $("watchLibList");
  const st = $("watchLibStatus");
  if (!watchLibItems.length) {
    st.textContent = "手表里还没有已下载的歌曲，或手表端版本太低不支持读取。";
    box.innerHTML = "";
    return;
  }
  st.textContent = `手表已有 ${total || watchLibItems.length} 首${(total || 0) > watchLibItems.length ? `（显示前 ${watchLibItems.length} 首）` : ""}`;
  box.innerHTML = watchLibItems
    .map((it, i) => `<div class="result-item">
      <div class="result-index">${i + 1}</div>
      <div class="result-meta"><strong>${esc(it.name || "未知歌曲")}</strong><small>${esc(it.singer || "未知歌手")}</small></div>
      <span class="source-badge src-${esc(it.source || "")}">来源：${esc(sourceLabel(it.source))}</span>
      <span class="tag tag-ok">手表已有</span>
    </div>`)
    .join("");
}

async function sendToWatch(btn) {
  if (btn.disabled) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = "发送中…";
  const name = btn.dataset.name || "歌曲";
  $("searchStatus").textContent = `正在查找《${name}》并发送到手表…`;
  try {
    const r = await request("sendToWatch", {
      sid: btn.dataset.sid,
      id: btn.dataset.id,
      source: btn.dataset.source,
    });
    if (r.exists || r.skipped) {
      watchLibSids.add(String(r.sid || btn.dataset.sid));
      btn.textContent = "手表已有 ✓";
      $("searchStatus").textContent = `手表已有《${r.name || name}》，无需重复下载。`;
      return;
    }
    btn.textContent = "已发送 ✓";
    $("searchStatus").textContent = `已发送《${r.name || name}》到手表，手表将开始下载。`;
  } catch (e) {
    btn.disabled = false;
    btn.textContent = old || "下载到手表";
    const msg = String(e?.message || e || "发送失败");
    $("searchStatus").textContent = `发送失败：${msg}`;
  }
}

$("resultList").addEventListener("click", (ev) => {
  const btn = ev.target.closest("button[data-dl]");
  if (btn) sendToWatch(btn);
});

$("readWatchBtn").addEventListener("click", async () => {
  try {
    const r = await request("readWatch");
    applyState(r);
    $("watchLibStatus").textContent = "正在读取手表里的歌曲，请稍候…";
    setTimeout(fetchWatchLibrary, 1200);
    setTimeout(fetchWatchLibrary, 3000);
  } catch (e) {
    $("watchLibStatus").textContent = `读取失败：${e?.message || e}`;
  }
});

$("refreshBtn").addEventListener("click", async () => {
  try {
    const r = await request("enableWatch");
    applyState(r);
  } catch (e) {
    $("deviceList").innerHTML = `<div class="empty err">连接手表失败：${esc(e?.message || e)}</div>`;
  }
});

$("sourceSelect").addEventListener("change", async () => {
  const source = $("sourceSelect").value;
  try {
    localStorage.setItem("lx_ab_source", source);
  } catch {}
  try {
    const r = await request("setConfig", { source });
    applyState(r);
  } catch (e) {
    $("searchStatus").textContent = `保存歌曲来源失败：${e?.message || e}`;
  }
});

$("clearLogsBtn").addEventListener("click", async () => {
  try {
    const r = await request("clearLogs");
    applyState(r);
  } catch {}
});

if (web) {
  web.on("lx.state", (payload) => {
    applyState(payload);
  });
}

async function boot() {
  if (!web) return;
  try {
    const saved = localStorage.getItem("lx_ab_source");
    if (["all", "kw", "wy", "kg", "tx", "mg"].includes(saved)) $("sourceSelect").value = saved;
  } catch {}
  try {
    await web.ready;
    const r = await request("refresh");
    applyState(r);
    const saved = $("sourceSelect").value;
    if (saved && r.source !== saved) {
      const r2 = await request("setConfig", { source: saved });
      applyState(r2);
    }
    // 打开插件后自动刷新手表连接，并读取手表里已有的歌曲（相当于自动点一次「刷新手表连接」）
    try {
      const w = await request("enableWatch");
      applyState(w);
      if ((w.devices || []).length) {
        $("watchLibStatus").textContent = "正在读取手表里的歌曲，请稍候…";
        setTimeout(fetchWatchLibrary, 700);
        setTimeout(fetchWatchLibrary, 2200);
      }
    } catch (e) {
      $("deviceList").innerHTML = `<div class="empty err">连接手表失败：${esc(e?.message || e)}</div>`;
    }
  } catch (e) {
    const msg = String(e?.message || e || "连接 AstroBox 失败");
    setStatus("连接 AstroBox 失败", "err");
    $("deviceList").innerHTML = `<div class="empty err">连接 AstroBox 失败：${esc(msg)}</div>`;
    $("searchStatus").textContent = `连接 AstroBox 失败：${msg}`;
  }
}

boot();