"use strict";

const MAX_PER_TAB = 60;
const reqHeadersCache = new Map();
const tabUrls = new Map();

const MEDIA_URL_RULES = [
  { type: "m3u8", re: /\.m3u8(\?|$|#)/i },
  { type: "flv", re: /\.flv(\?|$|#)/i },
  { type: "mp4", re: /\.(mp4|m4v|webm)(\?|$|#)/i }
];

const IGNORE_URL_RE = /\.(ts|m4s|key|jpg|jpeg|png|gif|webp|svg|ico|css|woff2?|vtt|srt)(\?|$|#)/i;

function isLocalServer(url) {
  return /^https?:\/\/(localhost|127\.0\.0\.1):3001(\/|$)/i.test(url);
}

function detectTypeByUrl(url) {
  if (!url || !/^https?:\/\//i.test(url) || isLocalServer(url)) return null;
  if (IGNORE_URL_RE.test(url)) return null;
  for (const r of MEDIA_URL_RULES) {
    if (r.re.test(url)) return r.type;
  }
  return null;
}

function detectTypeByContentType(ct) {
  const s = String(ct || "").toLowerCase();
  if (s.includes("mpegurl") || s.includes("x-mpegurl") || s.includes("vnd.apple.mpegurl")) return "m3u8";
  if (s.includes("video/x-flv")) return "flv";
  if (s.includes("video/mp4") || s.includes("video/webm")) return "mp4";
  return null;
}

function extractHeaders(list) {
  const out = { referer: "", origin: "", ua: "", cookie: "" };
  if (!Array.isArray(list)) return out;
  for (const h of list) {
    const name = String(h.name || "").toLowerCase();
    const val = String(h.value || "");
    if (name === "referer") out.referer = val;
    else if (name === "origin") out.origin = val;
    else if (name === "user-agent") out.ua = val;
    else if (name === "cookie") out.cookie = val;
  }
  return out;
}

function scoreStream(item) {
  let score = 0;
  if (item.type === "m3u8") score += 100;
  else if (item.type === "flv") score += 60;
  else score += 30;
  const u = item.url.toLowerCase();
  if (u.includes("playlist.m3u8") || u.includes("master.m3u8") || u.includes("index.m3u8")) score += 25;
  if (/1080|2160|4k|uhd|origin/i.test(u)) score += 10;
  if (/preview|thumb|trailer|ad[s_/-]/i.test(u)) score -= 40;
  return score;
}

function compareStreams(a, b) {
  const rankDiff = scoreStream(b) - scoreStream(a);
  if (rankDiff !== 0) return rankDiff;
  const sizeDiff = (b.size || 0) - (a.size || 0);
  if (sizeDiff !== 0) return sizeDiff;
  return (b.ts || 0) - (a.ts || 0);
}

function parseTotalSize(contentLength, contentRange) {
  if (contentRange) {
    const m = String(contentRange).match(/\/(\d+)\s*$/);
    if (m) {
      const total = parseInt(m[1], 10);
      if (total > 0) return total;
    }
  }
  return parseInt(contentLength || "0", 10) || 0;
}

async function getTabStreams(tabId) {
  const key = "tab_" + tabId;
  try {
    const data = await chrome.storage.session.get(key);
    return Array.isArray(data[key]) ? data[key] : [];
  } catch (_) {
    return [];
  }
}

async function saveTabStreams(tabId, list) {
  const key = "tab_" + tabId;
  try {
    await chrome.storage.session.set({ [key]: list });
  } catch (_) {}
  updateBadge(tabId, list.length);
}

function updateBadge(tabId, count) {
  if (typeof tabId !== "number" || tabId < 0) return;
  try {
    chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : "" });
    if (count > 0) {
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#238636" });
    }
  } catch (_) {}
}

async function recordStream(tabId, url, type, hdrs, sizeBytes) {
  if (typeof tabId !== "number" || tabId < 0) return;
  if (!url || isLocalServer(url)) return;

  const list = await getTabStreams(tabId);
  const existingIdx = list.findIndex((x) => x.url === url);
  const now = Date.now();
  const entry = {
    url,
    type,
    referer: (hdrs && hdrs.referer) || "",
    origin: (hdrs && hdrs.origin) || "",
    ua: (hdrs && hdrs.ua) || "",
    cookie: (hdrs && hdrs.cookie) || "",
    size: sizeBytes || 0,
    ts: now
  };

  if (existingIdx >= 0) {
    const prev = list[existingIdx];
    list[existingIdx] = {
      url,
      type: type || prev.type,
      referer: entry.referer || prev.referer,
      origin: entry.origin || prev.origin,
      ua: entry.ua || prev.ua,
      cookie: entry.cookie || prev.cookie,
      size: Math.max(entry.size || 0, prev.size || 0),
      ts: now
    };
  } else {
    list.unshift(entry);
  }

  list.sort(compareStreams);
  if (list.length > MAX_PER_TAB) list.length = MAX_PER_TAB;
  await saveTabStreams(tabId, list);
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0 || !details.url || isLocalServer(details.url)) return;
    const hdrs = extractHeaders(details.requestHeaders);
    if (reqHeadersCache.size > 400) {
      const firstKey = reqHeadersCache.keys().next().value;
      if (firstKey) reqHeadersCache.delete(firstKey);
    }
    reqHeadersCache.set(details.requestId, { hdrs, url: details.url, tabId: details.tabId, ts: Date.now() });

    const type = detectTypeByUrl(details.url);
    if (type) {
      recordStream(details.tabId, details.url, type, hdrs, 0);
    }
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders", "extraHeaders"]
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || !details.url || isLocalServer(details.url)) return;
    const cached = reqHeadersCache.get(details.requestId);
    reqHeadersCache.delete(details.requestId);

    if (details.statusCode >= 400) return;

    let contentType = "";
    let contentLength = "";
    let contentRange = "";
    if (Array.isArray(details.responseHeaders)) {
      for (const h of details.responseHeaders) {
        const name = String(h.name || "").toLowerCase();
        if (name === "content-type") contentType = h.value || "";
        else if (name === "content-length") contentLength = h.value || "";
        else if (name === "content-range") contentRange = h.value || "";
      }
    }

    const totalSize = parseTotalSize(contentLength, contentRange);
    const type = detectTypeByContentType(contentType) || detectTypeByUrl(details.url);
    if (!type) return;
    // Filter tiny mp4 tracking clips (< 100KB) if total size is known
    if (type === "mp4" && totalSize > 0 && totalSize < 100 * 1024) return;

    const hdrs = (cached && cached.hdrs) || { referer: "", origin: "", ua: "", cookie: "" };
    recordStream(details.tabId, details.url, type, hdrs, totalSize);
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading" && changeInfo.url) {
    const prev = tabUrls.get(tabId);
    const nextBase = changeInfo.url.split("#")[0];
    if (prev && prev !== nextBase) {
      await saveTabStreams(tabId, []);
    }
    tabUrls.set(tabId, nextBase);
  } else if (tab && tab.url && !tabUrls.has(tabId)) {
    tabUrls.set(tabId, tab.url.split("#")[0]);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabUrls.delete(tabId);
  chrome.storage.session.remove("tab_" + tabId).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.action) return false;
  if (msg.action === "GET_STREAMS") {
    getTabStreams(msg.tabId).then((streams) => sendResponse({ ok: true, streams }));
    return true;
  }
  if (msg.action === "CLEAR_STREAMS") {
    saveTabStreams(msg.tabId, []).then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});
