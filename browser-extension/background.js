"use strict";

const MAX_PER_TAB = 60;
const REQ_CACHE_MAX = 400;
const REQ_CACHE_TTL_MS = 5 * 60 * 1000;

const MEDIA_URL_RULES = [
  { type: "m3u8", re: /\.m3u8(\?|$|#)/i },
  { type: "flv", re: /\.flv(\?|$|#)/i },
  { type: "mp4", re: /\.(mp4|m4v|webm)(\?|$|#)/i },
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
  const u = String(item.url || "").toLowerCase();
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

function createTabStreamManager(storageArea, onBadgeUpdate) {
  const tabQueues = new Map();
  const tabUrlsMem = new Map();

  function enqueue(tabId, fn) {
    const prev = tabQueues.get(tabId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.finally(() => {
      if (tabQueues.get(tabId) === tail) {
        tabQueues.delete(tabId);
      }
    });
    tabQueues.set(tabId, tail);
    return next;
  }

  async function getTabStreams(tabId) {
    const key = "tab_" + tabId;
    try {
      const data = await storageArea.get(key);
      return Array.isArray(data[key]) ? data[key] : [];
    } catch (_) {
      return [];
    }
  }

  async function saveTabStreams(tabId, list) {
    const key = "tab_" + tabId;
    try {
      await storageArea.set({ [key]: list });
    } catch (_) {}
    if (typeof onBadgeUpdate === "function") {
      onBadgeUpdate(tabId, list.length);
    }
  }

  function recordStream(tabId, url, type, hdrs, sizeBytes) {
    if (typeof tabId !== "number" || tabId < 0) return Promise.resolve();
    if (!url || isLocalServer(url)) return Promise.resolve();

    return enqueue(tabId, async () => {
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
        ts: now,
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
          ts: now,
        };
      } else {
        list.unshift(entry);
      }

      list.sort(compareStreams);
      if (list.length > MAX_PER_TAB) list.length = MAX_PER_TAB;
      await saveTabStreams(tabId, list);
      return list;
    });
  }

  function clearTabStreams(tabId) {
    if (typeof tabId !== "number" || tabId < 0) return Promise.resolve();
    return enqueue(tabId, async () => {
      await saveTabStreams(tabId, []);
    });
  }

  function handleTabUrlUpdate(tabId, nextUrl) {
    if (typeof tabId !== "number" || tabId < 0 || !nextUrl) return Promise.resolve();
    const nextBase = String(nextUrl).split("#")[0];
    const urlKey = "taburl_" + tabId;
    return enqueue(tabId, async () => {
      let prev = tabUrlsMem.get(tabId);
      if (!prev) {
        try {
          const stored = await storageArea.get(urlKey);
          prev = stored[urlKey];
        } catch (_) {}
      }
      if (prev && prev !== nextBase) {
        await saveTabStreams(tabId, []);
      }
      tabUrlsMem.set(tabId, nextBase);
      try {
        await storageArea.set({ [urlKey]: nextBase });
      } catch (_) {}
    });
  }

  function removeTab(tabId) {
    tabUrlsMem.delete(tabId);
    tabQueues.delete(tabId);
    return storageArea.remove(["tab_" + tabId, "taburl_" + tabId]).catch(() => {});
  }

  return {
    getTabStreams,
    saveTabStreams,
    recordStream,
    clearTabStreams,
    handleTabUrlUpdate,
    removeTab,
  };
}

function updateBadge(tabId, count) {
  if (typeof chrome === "undefined" || !chrome.action) return;
  if (typeof tabId !== "number" || tabId < 0) return;
  try {
    chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : "" });
    if (count > 0) {
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#238636" });
    }
  } catch (_) {}
}

if (typeof chrome !== "undefined" && chrome.storage && chrome.webRequest) {
  const reqHeadersCache = new Map();
  const manager = createTabStreamManager(chrome.storage.session, updateBadge);

  function pruneReqCache() {
    if (reqHeadersCache.size <= REQ_CACHE_MAX) return;
    const now = Date.now();
    for (const [k, v] of reqHeadersCache.entries()) {
      if (now - v.ts > REQ_CACHE_TTL_MS || reqHeadersCache.size > REQ_CACHE_MAX) {
        reqHeadersCache.delete(k);
      }
    }
  }

  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      if (details.tabId < 0 || !details.url || isLocalServer(details.url)) return;
      const hdrs = extractHeaders(details.requestHeaders);
      pruneReqCache();
      reqHeadersCache.set(details.requestId, { hdrs, url: details.url, tabId: details.tabId, ts: Date.now() });

      const type = detectTypeByUrl(details.url);
      if (type) {
        manager.recordStream(details.tabId, details.url, type, hdrs, 0);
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
      if (type === "mp4" && totalSize > 0 && totalSize < 100 * 1024) return;

      const hdrs = (cached && cached.hdrs) || { referer: "", origin: "", ua: "", cookie: "" };
      manager.recordStream(details.tabId, details.url, type, hdrs, totalSize);
    },
    { urls: ["<all_urls>"] },
    ["responseHeaders"]
  );

  chrome.webRequest.onCompleted.addListener(
    (details) => {
      reqHeadersCache.delete(details.requestId);
    },
    { urls: ["<all_urls>"] }
  );

  chrome.webRequest.onErrorOccurred.addListener(
    (details) => {
      reqHeadersCache.delete(details.requestId);
    },
    { urls: ["<all_urls>"] }
  );

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === "loading" && changeInfo.url) {
      manager.handleTabUrlUpdate(tabId, changeInfo.url);
    } else if (tab && tab.url && changeInfo.status === "complete") {
      manager.handleTabUrlUpdate(tabId, tab.url);
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    manager.removeTab(tabId);
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.action) return false;
    if (msg.action === "GET_STREAMS") {
      manager.getTabStreams(msg.tabId).then((streams) => sendResponse({ ok: true, streams }));
      return true;
    }
    if (msg.action === "CLEAR_STREAMS") {
      manager.clearTabStreams(msg.tabId).then(() => sendResponse({ ok: true }));
      return true;
    }
    return false;
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    isLocalServer,
    detectTypeByUrl,
    detectTypeByContentType,
    extractHeaders,
    scoreStream,
    compareStreams,
    parseTotalSize,
    createTabStreamManager,
  };
}
