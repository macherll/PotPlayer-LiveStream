"use strict";

const SERVER = "http://127.0.0.1:3001";

const SUPPORTED_PLATFORMS = [
  { name: "B站", re: /(live\.bilibili\.com|bilibili\.com\/video|b23\.tv)/i },
  { name: "斗鱼", re: /douyu\.com\/\w+/i },
  { name: "虎牙", re: /huya\.com\/\w+/i },
  { name: "抖音直播", re: /(live\.douyin\.com|v\.douyin\.com)/i },
  { name: "Twitch", re: /twitch\.tv\/[a-zA-Z0-9_]+/i },
  { name: "AcFun", re: /(live\.acfun\.cn|acfun\.cn\/v\/ac)/i },
  { name: "快手", re: /(live\.kuaishou\.com|kuaishou\.com\/live)/i },
  { name: "YY", re: /yy\.com\/\d+/i },
  { name: "网易CC", re: /cc\.163\.com\/\d+/i },
  { name: "花椒", re: /huajiao\.com\/l\/\d+/i }
];

const CN_DIRECT_HOSTS = [
  "bilibili.com", "bilivideo.com", "bilivideo.cn",
  "douyu.com", "douyucdn.cn", "douyucdn2.cn",
  "huya.com", "msstatic.com",
  "douyin.com", "douyinliving.com", "douyincdn.com",
  "acfun.cn", "kuaishou.com", "kuaishouzt.com",
  "yy.com", "163.com", "huajiao.com",
  "iqiyi.com", "qq.com", "youku.com", "mgtv.com", "weibo.com"
];

let activeTab = null;
let capturedStreams = [];

function toast(msg, isErr) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = "toast show" + (isErr ? " err" : "");
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.className = "toast"; }, 2400);
}

function escHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function isDomesticUrl(urlStr) {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    return CN_DIRECT_HOSTS.some((d) => h === d || h.endsWith("." + d));
  } catch (_) {
    return false;
  }
}

function formatSize(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  if (bytes >= 1024) return Math.round(bytes / 1024) + " KB";
  return bytes + " B";
}

function streamRank(item) {
  let s = item.type === "m3u8" ? 100 : item.type === "flv" ? 60 : 30;
  const u = String(item.url || "").toLowerCase();
  if (u.includes("playlist.m3u8") || u.includes("master.m3u8") || u.includes("index.m3u8")) {
    s += 25;
  }
  if (/1080|2160|4k|uhd|origin/i.test(u)) s += 10;
  if (/preview|thumb|trailer|ad[s_/-]/i.test(u)) s -= 40;
  return s;
}

function shortLabel(urlStr) {
  try {
    const u = new URL(urlStr);
    const segs = u.pathname.split("/").filter(Boolean);
    const tail = segs.slice(-2).join("/") || u.pathname;
    return `${u.hostname} / ${tail}`;
  } catch (_) {
    return urlStr;
  }
}

async function checkServer() {
  const dot = document.getElementById("srvDot");
  const warn = document.getElementById("srvWarn");
  const hint = document.getElementById("proxyHint");
  try {
    const r = await fetch(SERVER + "/api/status", { cache: "no-store" });
    const d = await r.json();
    if (d && d.ok) {
      dot.className = "dot ok";
      warn.style.display = "none";
      hint.textContent = d.proxy && d.proxy !== "disabled" ? d.proxy.replace(/^https?:\/\//, "") : "未配置代理";
      return true;
    }
  } catch (_) {}
  dot.className = "dot err";
  warn.style.display = "block";
  hint.textContent = "服务离线";
  return false;
}

async function initProxyOptions(tabUrl) {
  const chkProxy = document.getElementById("chkProxy");
  const chkCookie = document.getElementById("chkCookie");
  const stored = await chrome.storage.local.get(["sendCookie"]);
  if (typeof stored.sendCookie === "boolean") {
    chkCookie.checked = stored.sendCookie;
  }
  // Smart default per tab: domestic sites default direct, overseas sites default proxy
  chkProxy.checked = tabUrl ? !isDomesticUrl(tabUrl) : true;
  chkCookie.addEventListener("change", () => {
    chrome.storage.local.set({ sendCookie: chkCookie.checked });
  });
}

function setupPlatformCard(tab) {
  if (!tab || !tab.url) return;
  const matched = SUPPORTED_PLATFORMS.find((p) => p.re.test(tab.url));
  if (!matched) return;
  const card = document.getElementById("platCard");
  document.getElementById("platTitle").textContent = `当前页面：${matched.name}（原生插件支持）`;
  card.style.display = "block";

  document.getElementById("btnPlatPot").addEventListener("click", async () => {
    try {
      const r = await fetch(SERVER + "/api/open-potplayer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: tab.url })
      });
      const d = await r.json();
      if (r.ok && d.ok) toast("已拉起 PotPlayer 播放");
      else toast(d.error || "启动失败", true);
    } catch (e) {
      toast("无法连接本地服务", true);
    }
  });

  document.getElementById("btnPlatFav").addEventListener("click", async () => {
    try {
      const r = await fetch(SERVER + "/api/favorites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: tab.url, name: (tab.title || "").slice(0, 60) })
      });
      const d = await r.json();
      if (r.ok && d.ok) toast(d.duplicate ? "已在收藏列表中" : "已加入收藏");
      else toast(d.error || "收藏失败", true);
    } catch (e) {
      toast("无法连接本地服务", true);
    }
  });
}

function buildPayload(stream, opts = {}) {
  const useProxy = document.getElementById("chkProxy").checked;
  const useCookie = document.getElementById("chkCookie").checked;
  const referer = stream.referer || (activeTab && activeTab.url) || "";
  let origin = stream.origin || "";
  if (!origin && referer) {
    try { origin = new URL(referer).origin; } catch (_) {}
  }
  return {
    url: stream.url,
    type: stream.type,
    referer,
    origin,
    ua: stream.ua || navigator.userAgent,
    cookie: useCookie ? (stream.cookie || "") : "",
    proxy: useProxy,
    openPotPlayer: opts.openPotPlayer !== false,
    inspect: Boolean(opts.inspect)
  };
}

async function playStream(idx) {
  const s = capturedStreams[idx];
  if (!s) return;
  try {
    const r = await fetch(SERVER + "/api/play-media", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildPayload(s, { openPotPlayer: true }))
    });
    const d = await r.json();
    if (r.ok && d.ok && d.launched) {
      toast("已通过本地代理拉起 PotPlayer");
    } else {
      toast(d.launchError || d.error || "拉起 PotPlayer 失败", true);
    }
  } catch (e) {
    toast("连接本地服务失败，请确认后台已启动", true);
  }
}

async function copyProxyUrl(idx) {
  const s = capturedStreams[idx];
  if (!s) return;
  try {
    const r = await fetch(SERVER + "/api/play-media", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildPayload(s, { openPotPlayer: false }))
    });
    const d = await r.json();
    if (r.ok && d.playUrl) {
      await navigator.clipboard.writeText(d.playUrl);
      toast("已复制代理播放地址（可 Ctrl+U 粘贴进 PotPlayer）");
    } else {
      toast(d.error || "生成失败", true);
    }
  } catch (e) {
    toast("连接本地服务失败", true);
  }
}

async function inspectM3u8(idx, btn) {
  const s = capturedStreams[idx];
  if (!s) return;
  const box = document.getElementById("variants_" + idx);
  if (!box) return;
  btn.disabled = true;
  btn.textContent = "解析中...";
  try {
    const r = await fetch(SERVER + "/api/play-media", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildPayload(s, { openPotPlayer: false, inspect: true }))
    });
    const d = await r.json();
    if (!r.ok || !d.ok) {
      toast(d.error || "解析失败", true);
      return;
    }
    if (d.inspectError) {
      box.innerHTML = `<div style="color:#ff9c97;font-size:11px">读取失败：${escHtml(d.inspectError)}（可尝试切换「走本地代理」开关）</div>`;
      box.style.display = "flex";
      return;
    }
    const qs = d.qualities || [];
    if (qs.length === 0) {
      box.innerHTML = `<div style="color:var(--muted);font-size:11px">该 M3U8 为单一清晰度分片列表，直接点上方「PotPlayer 播放」即可。</div>`;
      box.style.display = "flex";
      return;
    }
    box.innerHTML = qs.map((q) => `
      <div class="v-row">
        <span><strong>${escHtml(q.label)}</strong> <span style="color:var(--muted)">${escHtml(q.detail)}</span></span>
        <button class="btn btn-green btn-xs" data-play-url="${escHtml(q.url)}">▶ 播放</button>
      </div>`).join("");
    box.style.display = "flex";
    box.querySelectorAll("button[data-play-url]").forEach((b) => {
      b.addEventListener("click", async () => {
        const u = b.getAttribute("data-play-url");
        const rr = await fetch(SERVER + "/api/open-potplayer", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: u })
        }).then((x) => x.json());
        if (rr.ok) toast("已拉起 PotPlayer 播放所选清晰度");
        else toast(rr.error || "启动失败", true);
      });
    });
  } catch (e) {
    toast("连接本地服务失败", true);
  } finally {
    btn.disabled = false;
    btn.textContent = "选清晰度";
  }
}

function renderStreams() {
  capturedStreams.sort((a, b) => {
    const r = streamRank(b) - streamRank(a);
    if (r !== 0) return r;
    const sz = (b.size || 0) - (a.size || 0);
    if (sz !== 0) return sz;
    return (b.ts || 0) - (a.ts || 0);
  });
  const countEl = document.getElementById("streamCount");
  const listEl = document.getElementById("streamList");
  countEl.textContent = `当前页面捕获的视频流 (${capturedStreams.length})`;

  if (capturedStreams.length === 0) {
    listEl.innerHTML = `<div class="empty">暂未捕获到视频流。<br>请先在网页里点击播放视频（或刷新页面），捕获到 .m3u8 / .mp4 / .flv 后会自动显示在这里。</div>`;
    return;
  }

  listEl.innerHTML = capturedStreams.map((s, i) => {
    const sizeTxt = formatSize(s.size);
    return `
      <div class="stream-item">
        <div class="s-top">
          <span class="tag ${s.type === "m3u8" ? "m3u8" : ""}">${escHtml(s.type)}</span>
          <span class="s-name" title="${escHtml(s.url)}">${escHtml(shortLabel(s.url))}</span>
          ${sizeTxt ? `<span style="font-size:11px;color:var(--muted)">${escHtml(sizeTxt)}</span>` : ""}
        </div>
        <div class="s-url" title="${escHtml(s.url)}">${escHtml(s.url)}</div>
        <div class="row">
          <button class="btn btn-green btn-xs" data-act="play" data-idx="${i}">▶ PotPlayer 播放</button>
          ${s.type === "m3u8" ? `<button class="btn btn-primary btn-xs" data-act="inspect" data-idx="${i}">选清晰度</button>` : ""}
          <button class="btn btn-xs" data-act="copyProxy" data-idx="${i}">复制代理地址</button>
          <button class="btn btn-xs" data-act="copyRaw" data-idx="${i}">复制原链</button>
        </div>
        <div class="variants" id="variants_${i}" style="display:none"></div>
      </div>`;
  }).join("");

  listEl.querySelectorAll("button[data-act]").forEach((btn) => {
    const act = btn.getAttribute("data-act");
    const idx = parseInt(btn.getAttribute("data-idx"), 10);
    btn.addEventListener("click", () => {
      if (act === "play") playStream(idx);
      else if (act === "inspect") inspectM3u8(idx, btn);
      else if (act === "copyProxy") copyProxyUrl(idx);
      else if (act === "copyRaw") {
        navigator.clipboard.writeText(capturedStreams[idx].url).then(() => toast("已复制原地址"));
      }
    });
  });
}

async function init() {
  document.getElementById("btnConsole").addEventListener("click", () => {
    chrome.tabs.create({ url: SERVER + "/login" });
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab || null;

  checkServer();
  await initProxyOptions(activeTab && activeTab.url);
  setupPlatformCard(activeTab);

  if (activeTab && typeof activeTab.id === "number") {
    const res = await chrome.runtime.sendMessage({ action: "GET_STREAMS", tabId: activeTab.id });
    capturedStreams = (res && res.streams) || [];
  }
  renderStreams();

  document.getElementById("btnClear").addEventListener("click", async () => {
    if (!activeTab) return;
    await chrome.runtime.sendMessage({ action: "CLEAR_STREAMS", tabId: activeTab.id });
    capturedStreams = [];
    renderStreams();
    toast("已清空当前页捕获列表");
  });
}

init();
