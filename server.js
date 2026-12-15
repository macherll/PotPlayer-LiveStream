"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const QRCode = require("qrcode");
const httpLib = require("./lib/http");

const DIR = __dirname;
const PORT = parseInt(process.env.PORT || "3001", 10);
const CURRENT_VERSION = "3.0.0";
const CONFIG_FILE = path.join(DIR, "config.json");
const LOG_FILE = path.join(DIR, "server.log");
const LEGACY_CONFIG_CANDIDATES = [
  path.join(DIR, "PotPlayer", "PlayParse", "LiveStream_Config.json"),
  path.join(process.env.ProgramFiles || "", "DAUM", "PotPlayer", "Extension", "Media", "PlayParse", "LiveStream_Config.json"),
  path.join(process.env["ProgramFiles(x86)"] || "", "DAUM", "PotPlayer", "Extension", "Media", "PlayParse", "LiveStream_Config.json"),
];

const POTPLAYER_EXE_CANDIDATES = [
  path.join(process.env.ProgramFiles || "", "DAUM", "PotPlayer", "PotPlayerMini64.exe"),
  path.join(process.env.ProgramFiles || "", "DAUM", "PotPlayer", "PotPlayer64.exe"),
  path.join(process.env["ProgramFiles(x86)"] || "", "DAUM", "PotPlayer", "PotPlayerMini.exe"),
  "D:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini64.exe",
  "D:\\DAUM\\PotPlayer\\PotPlayerMini64.exe",
  "D:\\PotPlayer\\PotPlayerMini64.exe",
];

const ALL_PLATFORMS = [
  "bilibili",
  "douyu",
  "huya",
  "douyin",
  "twitch",
  "acfun",
  "kuaishou",
  "yy",
  "cc",
  "huajiao",
];

function detectPotPlayerExe() {
  for (const p of POTPLAYER_EXE_CANDIDATES) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch (_) {}
  }
  return "";
}

function defaultConfig() {
  const platforms = {};
  for (const p of ALL_PLATFORMS) platforms[p] = { cookie: "" };
  return {
    settings: {
      proxy: "http://127.0.0.1:10808",
      proxyEnabled: true,
      proxyDomains: ["twitch.tv", "ttvnw.net", "jtvnw.net"],
      potplayerPath: detectPotPlayerExe(),
    },
    platforms,
    favorites: [],
  };
}

function normalizeConfig(raw) {
  const base = defaultConfig();
  if (!raw || typeof raw !== "object") return base;

  if (raw.settings && typeof raw.settings === "object") {
    base.settings = Object.assign(base.settings, raw.settings);
    if (!Array.isArray(base.settings.proxyDomains)) {
      base.settings.proxyDomains = defaultConfig().settings.proxyDomains;
    }
    if (!base.settings.potplayerPath) {
      base.settings.potplayerPath = detectPotPlayerExe();
    }
  }

  for (const p of ALL_PLATFORMS) {
    const src = (raw.platforms && raw.platforms[p]) || raw[p];
    if (src && typeof src === "object") {
      base.platforms[p] = Object.assign({ cookie: "" }, src);
    }
  }

  if (Array.isArray(raw.favorites)) {
    base.favorites = raw.favorites
      .filter((f) => f && f.url)
      .map((f) => ({
        id: f.id || crypto.randomBytes(6).toString("hex"),
        platform: f.platform || "",
        roomId: f.roomId || "",
        url: String(f.url).trim(),
        name: f.name || f.url,
        addedAt: f.addedAt || Date.now(),
      }));
  }

  return base;
}

function initConfig() {
  if (fs.existsSync(CONFIG_FILE)) return;
  let migrated = defaultConfig();
  for (const cand of LEGACY_CONFIG_CANDIDATES) {
    try {
      if (cand && fs.existsSync(cand)) {
        const legacy = JSON.parse(fs.readFileSync(cand, "utf8"));
        migrated = normalizeConfig(legacy);
        break;
      }
    } catch (_) {}
  }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(migrated, null, 2), "utf8");
}

let configCache = { mtimeMs: 0, data: null };

function readConfig() {
  try {
    const st = fs.statSync(CONFIG_FILE);
    if (configCache.data && configCache.mtimeMs === st.mtimeMs) {
      return configCache.data;
    }
    const parsed = normalizeConfig(JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")));
    configCache = { mtimeMs: st.mtimeMs, data: parsed };
    return parsed;
  } catch (_) {
    return configCache.data || defaultConfig();
  }
}

function writeConfig(cfg) {
  const normalized = normalizeConfig(cfg);
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(normalized, null, 2), "utf8");
  try {
    configCache = { mtimeMs: fs.statSync(CONFIG_FILE).mtimeMs, data: normalized };
  } catch (_) {
    configCache = { mtimeMs: 0, data: normalized };
  }
  return normalized;
}

function getPlatformCookie(platform) {
  const cfg = readConfig();
  return (cfg.platforms && cfg.platforms[platform] && cfg.platforms[platform].cookie) || "";
}

const LOG_MAX_BYTES = 512 * 1024;
const LOG_KEEP_BYTES = 128 * 1024;
let logWriteCount = 0;

function trimLogIfNeeded(forceCheck = false) {
  try {
    if (!forceCheck && logWriteCount % 50 !== 0) return;
    if (!fs.existsSync(LOG_FILE)) return;
    const stat = fs.statSync(LOG_FILE);
    if (stat.size <= LOG_MAX_BYTES) return;
    const fd = fs.openSync(LOG_FILE, "r");
    try {
      const readLen = Math.min(stat.size, LOG_KEEP_BYTES);
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
      let tail = buf.toString("utf8");
      const firstNl = tail.indexOf("\n");
      if (firstNl >= 0 && firstNl < tail.length - 1) {
        tail = tail.slice(firstNl + 1);
      }
      fs.writeFileSync(LOG_FILE, tail, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {}
}

function logLine(text) {
  const line = `[${new Date().toLocaleTimeString()}] ${text}\n`;
  try {
    logWriteCount += 1;
    trimLogIfNeeded(false);
    fs.appendFileSync(LOG_FILE, line, "utf8");
  } catch (_) {}
  console.log(line.trimEnd());
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 2 * 1024 * 1024) req.destroy();
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function jsonOK(res, data) {
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data));
}

function jsonErr(res, code, data) {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data));
}

// Bilibili QR login state
const biliSession = { buvid: "" };

async function biliGetBuvid() {
  if (biliSession.buvid) return biliSession.buvid;
  try {
    const r = await httpLib.request("https://api.bilibili.com/x/frontend/finger/spi", {
      settings: readConfig().settings,
    });
    const data = JSON.parse(r.body);
    if (data.code === 0 && data.data && data.data.b_3) {
      biliSession.buvid = `buvid3=${data.data.b_3}; buvid4=${data.data.b_4 || ""}`;
      return biliSession.buvid;
    }
  } catch (_) {}
  biliSession.buvid = "buvid3=" + crypto.randomUUID();
  return biliSession.buvid;
}

const BILI_TV_APPKEY = "4409e2ce8ffd12b8";
const BILI_TV_APPSEC = "59b43e04ad6965f34319062b478f83dd";

function biliTvSign(paramsObj) {
  const keys = Object.keys(paramsObj).sort();
  const qs = keys.map((k) => `${k}=${encodeURIComponent(paramsObj[k])}`).join("&");
  const sign = crypto.createHash("md5").update(qs + BILI_TV_APPSEC).digest("hex");
  return `${qs}&sign=${sign}`;
}

async function biliGetQR(mode) {
  const bv = await biliGetBuvid();
  if (mode === "tv") {
    const body = biliTvSign({
      appkey: BILI_TV_APPKEY,
      local_id: "0",
      ts: String(Math.floor(Date.now() / 1000)),
    });
    const r = await httpLib.request("https://passport.bilibili.com/x/passport-tv-login/qrcode/auth_code", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: bv },
      body,
      settings: readConfig().settings,
    });
    const data = JSON.parse(r.body);
    if (data.code !== 0 || !data.data) return { error: data.message || "TV QR generate failed" };
    const qrcode_image = await QRCode.toDataURL(data.data.url, { width: 256, margin: 1 });
    return {
      mode: "tv",
      qrcode_url: data.data.url,
      qrcode_key: data.data.auth_code,
      qrcode_image,
    };
  }

  const r = await httpLib.request(
    "https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header&go_url=https%3A%2F%2Fwww.bilibili.com%2F&web_location=333.1007",
    {
      headers: {
        Referer: "https://www.bilibili.com/",
        Origin: "https://www.bilibili.com",
        Cookie: bv,
      },
      settings: readConfig().settings,
    }
  );
  const data = JSON.parse(r.body);
  if (data.code !== 0 || !data.data) return { error: data.message || "QR generate failed" };
  if (r.cookies.length > 0) {
    biliSession.buvid = bv + "; " + r.cookies.map((c) => c.split(";")[0]).join("; ");
  }
  const qrcode_image = await QRCode.toDataURL(data.data.url, { width: 256, margin: 1 });
  return {
    mode: "web",
    qrcode_url: data.data.url,
    qrcode_key: data.data.qrcode_key,
    qrcode_image,
  };
}

async function biliPollQR(key, mode) {
  const bv = biliSession.buvid || (await biliGetBuvid());
  if (mode === "tv") {
    const body = biliTvSign({
      appkey: BILI_TV_APPKEY,
      auth_code: key,
      local_id: "0",
      ts: String(Math.floor(Date.now() / 1000)),
    });
    const r = await httpLib.request("https://passport.bilibili.com/x/passport-tv-login/qrcode/poll", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: bv },
      body,
      settings: readConfig().settings,
    });
    const data = JSON.parse(r.body);
    if (data.code === 0 && data.data && data.data.cookie_info && Array.isArray(data.data.cookie_info.cookies)) {
      const ckParts = data.data.cookie_info.cookies.map((c) => `${c.name}=${c.value}`);
      let ck = ckParts.join("; ");
      if (bv) ck = bv + "; " + ck;
      biliSession.buvid = "";
      const cfg = readConfig();
      cfg.platforms.bilibili.cookie = ck;
      if (data.data.refresh_token) cfg.platforms.bilibili.refresh_token = data.data.refresh_token;
      writeConfig(cfg);
      return { code: 0, cookie: ck, refresh_token: data.data.refresh_token || "" };
    }
    return { code: data.code, message: data.message || "" };
  }

  const r = await httpLib.request(
    "https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=" +
      encodeURIComponent(key) +
      "&source=main-fe-header",
    {
      headers: {
        Referer: "https://www.bilibili.com/",
        Origin: "https://www.bilibili.com",
        Cookie: bv,
      },
      settings: readConfig().settings,
    }
  );
  const data = JSON.parse(r.body);
  const info = data.data || {};
  if (info.code === 0) {
    let ck = r.cookies.map((c) => c.split(";")[0]).join("; ");
    // Fallback: parse SESSDATA/bili_jct/DedeUserID from cross-domain url if Set-Cookie was empty
    if (!ck && info.url) {
      try {
        const u = new URL(info.url);
        const keep = ["DedeUserID", "DedeUserID__ckMd5", "SESSDATA", "bili_jct"];
        const pairs = keep.map((k) => (u.searchParams.get(k) ? `${k}=${u.searchParams.get(k)}` : "")).filter(Boolean);
        ck = pairs.join("; ");
      } catch (_) {}
    }
    if (bv) ck = bv + "; " + ck;
    biliSession.buvid = "";
    const cfg = readConfig();
    cfg.platforms.bilibili.cookie = ck;
    if (info.refresh_token) cfg.platforms.bilibili.refresh_token = info.refresh_token;
    writeConfig(cfg);
    return { code: 0, cookie: ck, refresh_token: info.refresh_token };
  }
  return { code: info.code !== undefined ? info.code : data.code, message: info.message || "" };
}

// Build context for platform modules
initConfig();
const platformModules = require("./platforms");

const platformCtx = {
  PORT,
  UA: httpLib.DEFAULT_UA,
  request: (u, opts) => httpLib.request(u, Object.assign({ settings: readConfig().settings }, opts || {})),
  httpsGet: (u, headers, extra) =>
    httpLib.request(u, Object.assign({ method: "GET", headers: headers || {}, settings: readConfig().settings }, extra || {})),
  httpsPostJSON: (u, headers, body, extra) =>
    httpLib.request(
      u,
      Object.assign(
        {
          method: "POST",
          headers: Object.assign({ "Content-Type": "application/json" }, headers || {}),
          body,
          settings: readConfig().settings,
        },
        extra || {}
      )
    ),
  httpsPostForm: (u, headers, body, extra) =>
    httpLib.request(
      u,
      Object.assign(
        {
          method: "POST",
          headers: Object.assign({ "Content-Type": "application/x-www-form-urlencoded" }, headers || {}),
          body,
          settings: readConfig().settings,
        },
        extra || {}
      )
    ),
  readConfig: () => {
    const cfg = readConfig();
    return Object.assign({}, cfg.platforms, { _full: cfg, settings: cfg.settings });
  },
  getCookie: getPlatformCookie,
  getSettings: () => readConfig().settings,
  makeM3u8ProxyUrl: (targetUrl, ref, forceProxy, altUrls) => {
    if (Array.isArray(altUrls) && altUrls.length > 0) {
      const { sid } = createMediaSession({
        url: targetUrl,
        altUrls,
        referer: ref || "",
        proxy: forceProxy,
      });
      return `http://127.0.0.1:${PORT}/api/m3u8/live.m3u8?sid=${encodeURIComponent(sid)}`;
    }
    let u = `http://127.0.0.1:${PORT}/api/m3u8?url=${encodeURIComponent(targetUrl)}`;
    if (ref) u += `&ref=${encodeURIComponent(ref)}`;
    if (forceProxy !== undefined) u += `&proxy=${forceProxy ? "1" : "0"}`;
    return u;
  },
  makeStreamProxyUrl: (targetUrl, ref, forceProxy, fileName, altUrls) => {
    const seg = fileName ? "/" + encodeURIComponent(fileName) : "";
    if (Array.isArray(altUrls) && altUrls.length > 0) {
      const { sid } = createMediaSession({
        url: targetUrl,
        altUrls,
        referer: ref || "",
        proxy: forceProxy,
      });
      return `http://127.0.0.1:${PORT}/api/proxy${seg}?sid=${encodeURIComponent(sid)}`;
    }
    let u = `http://127.0.0.1:${PORT}/api/proxy${seg}?url=${encodeURIComponent(targetUrl)}`;
    if (ref) u += `&ref=${encodeURIComponent(ref)}`;
    if (forceProxy !== undefined) u += `&proxy=${forceProxy ? "1" : "0"}`;
    return u;
  },
};

platformModules.loadAll(platformCtx);

// Lightweight favorites live-status cache (15s TTL; bilibili following with Stale-While-Revalidate + in-flight dedup)
const statusCache = new Map();
const BILI_FOLLOWING_FRESH_TTL = 25000;
const BILI_FOLLOWING_STALE_TTL = 180000;
let biliFollowingCache = { ts: 0, data: null };
let biliFollowingInFlight = null;

function _fetchBilibiliFollowingNow() {
  if (biliFollowingInFlight) {
    return biliFollowingInFlight;
  }
  const mod = platformModules.platforms["bilibili"];
  if (!mod || !mod._instance || typeof mod._instance.getFollowingLive !== "function") {
    return Promise.resolve({ ok: false, error: "B站模块未就绪", items: [], liveCount: 0 });
  }
  biliFollowingInFlight = (async () => {
    try {
      const res = await mod._instance.getFollowingLive();
      if (res && res.ok) {
        biliFollowingCache = { ts: Date.now(), data: res };
      }
      return res;
    } catch (e) {
      return { ok: false, error: e.message, items: [], liveCount: 0 };
    } finally {
      biliFollowingInFlight = null;
    }
  })();
  return biliFollowingInFlight;
}

async function getBilibiliFollowingLive(bypassCache) {
  const now = Date.now();
  const age = now - biliFollowingCache.ts;
  if (!bypassCache && biliFollowingCache.data) {
    if (age < BILI_FOLLOWING_FRESH_TTL) {
      return biliFollowingCache.data;
    }
    if (age < BILI_FOLLOWING_STALE_TTL) {
      // Stale-While-Revalidate: return immediately (<5ms) and refresh silently in background!
      _fetchBilibiliFollowingNow().catch(() => {});
      return biliFollowingCache.data;
    }
  }
  return _fetchBilibiliFollowingNow();
}
async function checkFavoriteStatus(fav, bypassCache) {
  const cacheKey = fav.url;
  const cached = statusCache.get(cacheKey);
  if (!bypassCache && cached && Date.now() - cached.ts < 15000) {
    return Object.assign({}, fav, cached.info);
  }
  let info = { live: false, title: "", author: "", cover: "", area: "", checked: true };
  try {
    const matched = platformModules.matchUrl(fav.url);
    if (matched) {
      const mod = platformModules.platforms[matched.platform];
      if (mod && mod._instance) {
        if (typeof mod._instance.getInfo === "function") {
          const r = await mod._instance.getInfo(matched.id);
          if (r) info = Object.assign(info, r);
        } else if (typeof mod._instance.getStream === "function") {
          const r = await mod._instance.getStream(matched.id);
          info.live = Boolean(r && r.url && !r.error);
          if (r && r.title) info.title = r.title;
          if (r && r.author) info.author = r.author;
          if (r && r.cover) info.cover = r.cover;
        }
      }
    }
  } catch (e) {
    info.error = e.message;
  }
  statusCache.set(cacheKey, { ts: Date.now(), info });
  return Object.assign({}, fav, info);
}

const mediaSessions = new Map();
const MEDIA_SESSION_TTL = 12 * 3600 * 1000;

function createMediaSession(opts = {}) {
  const now = Date.now();
  if (mediaSessions.size > 300) {
    for (const [k, v] of mediaSessions.entries()) {
      if (now - v.createdAt > MEDIA_SESSION_TTL || mediaSessions.size > 240) {
        mediaSessions.delete(k);
      }
    }
  }
  const sid = crypto.randomBytes(6).toString("hex");
  const referer = String(opts.referer || "").trim();
  let origin = String(opts.origin || "").trim();
  if (!origin && referer) {
    try {
      origin = new URL(referer).origin;
    } catch (_) {}
  }
  const entry = {
    url: String(opts.url || "").trim(),
    altUrls: Array.isArray(opts.altUrls) ? opts.altUrls.filter(Boolean) : [],
    referer,
    origin,
    ua: String(opts.ua || "").trim(),
    cookie: String(opts.cookie || "").trim(),
    proxy: typeof opts.proxy === "boolean" ? opts.proxy : undefined,
    createdAt: now,
  };
  mediaSessions.set(sid, entry);
  return { sid, entry };
}

function getMediaSession(sid) {
  if (!sid) return null;
  const entry = mediaSessions.get(sid);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > MEDIA_SESSION_TTL) {
    mediaSessions.delete(sid);
    return null;
  }
  return entry;
}

function parseM3u8Variants(body, baseUrl, sid) {
  const lines = String(body || "").split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!/^#EXT-X-STREAM-INF:/i.test(line)) continue;
    let nextUri = "";
    for (let j = i + 1; j < lines.length; j++) {
      const cand = lines[j].trim();
      if (!cand) continue;
      if (cand.startsWith("#")) continue;
      nextUri = cand;
      i = j;
      break;
    }
    if (!nextUri) continue;
    let abs;
    try {
      abs = new URL(nextUri, baseUrl).href;
    } catch (_) {
      continue;
    }
    const resMatch = line.match(/RESOLUTION=(\d+x\d+)/i);
    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const nameMatch = line.match(/NAME="([^"]+)"/i);
    const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
    const resolution = resMatch ? resMatch[1] : "";
    const height = resolution ? parseInt(resolution.split("x")[1], 10) : 0;
    const label = nameMatch
      ? nameMatch[1]
      : height
      ? `${height}p`
      : bw
      ? `${Math.round(bw / 1000)}kbps`
      : `线路 ${variants.length + 1}`;
    const detail = [resolution, bw ? `${(bw / 1e6).toFixed(2)}Mbps` : ""].filter(Boolean).join(" / ") || label;
    variants.push({
      label,
      detail,
      bandwidth: bw,
      height,
      rawUrl: abs,
      url: `http://localhost:${PORT}/api/m3u8/stream.m3u8?url=${encodeURIComponent(abs)}&sid=${encodeURIComponent(sid)}`,
    });
  }
  variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  return variants;
}

function openInPotPlayer(targetUrl) {
  const cfg = readConfig();
  const exe = cfg.settings.potplayerPath || detectPotPlayerExe();
  if (!exe || !fs.existsSync(exe)) {
    return { ok: false, error: "未找到 PotPlayer 可执行文件，请在设置中填写 PotPlayerMini64.exe 路径" };
  }
  try {
    const child = spawn(exe, [targetUrl], { detached: true, stdio: "ignore" });
    child.unref();
    return { ok: true, exe, url: targetUrl };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = reqUrl.pathname;
  const method = req.method.toUpperCase();

  if (!pathname.startsWith("/api/proxy") && !pathname.startsWith("/api/ts")) {
    logLine(`${method} ${pathname}${reqUrl.search ? reqUrl.search.slice(0, 120) : ""}`);
  }

  if (method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  try {
    // Web console
    if ((pathname === "/" || pathname === "/login") && method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(fs.readFileSync(path.join(DIR, "login.html"), "utf8"));
      return;
    }

    // Health & status (also used by PotPlayer ServerCheck)
    if ((pathname === "/api/version" || pathname === "/api/status") && method === "GET") {
      const cfg = readConfig();
      const cookies = {};
      for (const p of ALL_PLATFORMS) {
        cookies[p] = Boolean(cfg.platforms[p] && cfg.platforms[p].cookie);
      }
      jsonOK(res, {
        ok: true,
        version: CURRENT_VERSION,
        port: PORT,
        configFile: CONFIG_FILE,
        proxy: cfg.settings.proxyEnabled ? cfg.settings.proxy : "disabled",
        potplayerPath: cfg.settings.potplayerPath,
        platforms: platformModules.getPlatformsInfo(),
        cookies,
        favoritesCount: cfg.favorites.length,
      });
      return;
    }

    // Config GET / POST
    if (pathname === "/api/config" && method === "GET") {
      const cfg = readConfig();
      jsonOK(res, Object.assign({}, cfg.platforms, { settings: cfg.settings, favorites: cfg.favorites }));
      return;
    }

    if (pathname === "/api/settings" && method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const cfg = readConfig();
      if (typeof body.proxy === "string") cfg.settings.proxy = body.proxy.trim();
      if (typeof body.proxyEnabled === "boolean") cfg.settings.proxyEnabled = body.proxyEnabled;
      if (Array.isArray(body.proxyDomains)) {
        cfg.settings.proxyDomains = body.proxyDomains.map((s) => String(s).trim()).filter(Boolean);
      }
      if (typeof body.potplayerPath === "string") cfg.settings.potplayerPath = body.potplayerPath.trim();
      const saved = writeConfig(cfg);
      jsonOK(res, { ok: true, settings: saved.settings });
      return;
    }

    if (pathname === "/api/config" && method === "POST") {
      const parsed = JSON.parse((await readBody(req)) || "{}");
      const cfg = readConfig();
      for (const k of ALL_PLATFORMS) {
        if (parsed[k] && typeof parsed[k] === "object" && parsed[k].cookie !== undefined) {
          cfg.platforms[k].cookie = String(parsed[k].cookie).trim();
        }
      }
      writeConfig(cfg);
      jsonOK(res, { ok: true });
      return;
    }

    // Per-platform cookie save
    const ckMatch = pathname.match(/^\/api\/cookie\/([a-z0-9]+)$/);
    if (ckMatch && method === "POST") {
      const plat = ckMatch[1];
      if (!ALL_PLATFORMS.includes(plat)) return jsonErr(res, 400, { error: "unknown platform" });
      const raw = (await readBody(req)).trim();
      let cookie = raw;
      try {
        const j = JSON.parse(raw);
        if (j && typeof j.cookie === "string") cookie = j.cookie.trim();
      } catch (_) {}
      const cfg = readConfig();
      cfg.platforms[plat].cookie = cookie;
      writeConfig(cfg);
      jsonOK(res, { ok: true });
      return;
    }

    // Bilibili QR login (supports web & tv modes)
    if (pathname === "/api/qr/bilibili" && method === "GET") {
      const mode = reqUrl.searchParams.get("mode") || "web";
      const r = await biliGetQR(mode);
      jsonOK(res, r);
      return;
    }

    if (pathname === "/api/qr/bilibili/poll" && method === "GET") {
      const key = reqUrl.searchParams.get("key") || "";
      const mode = reqUrl.searchParams.get("mode") || "web";
      if (!key) return jsonErr(res, 400, { error: "missing key" });
      const r = await biliPollQR(key, mode);
      jsonOK(res, r);
      return;
    }

    // Stream parsing by platform + id
    const streamMatch = pathname.match(/^\/api\/stream\/([a-z0-9]+)\/([0-9a-zA-Z_.-]+)$/);
    if (streamMatch && method === "GET") {
      const plat = streamMatch[1];
      const rid = streamMatch[2];
      const p = platformModules.platforms[plat];
      if (!p || !p._instance) return jsonErr(res, 404, { error: "unknown platform: " + plat });
      const fn =
        plat === "acfun" && rid.startsWith("ac") && p._instance.getVideo
          ? p._instance.getVideo
          : plat === "bilibili" && rid.startsWith("BV") && p._instance.getVideo
          ? p._instance.getVideo
          : p._instance.getStream;
      if (!fn) return jsonErr(res, 400, { error: "no handler for " + plat });
      const r = await fn(rid);
      if (r && r.url) return jsonOK(res, r);
      return jsonErr(res, 400, r || { error: "stream not found" });
    }

    // Auto-detect URL (used by PotPlayer PlayitemParse & Web Console)
    if (pathname === "/api/detect" && (method === "POST" || method === "GET")) {
      let targetUrl = "";
      if (method === "GET") {
        targetUrl = reqUrl.searchParams.get("url") || "";
      } else {
        const body = await readBody(req);
        try {
          const j = JSON.parse(body);
          targetUrl = j.url || "";
        } catch (_) {
          targetUrl = body.trim();
        }
      }
      if (!targetUrl) return jsonErr(res, 400, { error: "missing url" });
      const r = await platformModules.detectAndPlay(targetUrl, platformCtx);
      if (r && r.url) return jsonOK(res, r);
      return jsonErr(res, 400, r || { error: "stream not found" });
    }

    // M3U8 proxy & rewriter (supports /api/m3u8 and /api/m3u8/*.m3u8, GET/HEAD, sid session headers, CDN racing, and proxy)
    if ((pathname === "/api/m3u8" || pathname.startsWith("/api/m3u8/")) && (method === "GET" || method === "HEAD")) {
      const sid = reqUrl.searchParams.get("sid") || "";
      const sess = getMediaSession(sid);
      const mUrl = reqUrl.searchParams.get("url") || (sess && sess.url) || "";
      const altUrls = !reqUrl.searchParams.get("url") && sess && Array.isArray(sess.altUrls) ? sess.altUrls : [];
      const ref = reqUrl.searchParams.get("ref") || (sess && sess.referer) || "";
      const origin = reqUrl.searchParams.get("origin") || (sess && sess.origin) || "";
      const ua = (sess && sess.ua) || "";
      const cookie = (sess && sess.cookie) || "";
      const proxyParam = reqUrl.searchParams.get("proxy");
      const forceProxy =
        proxyParam === "1"
          ? true
          : proxyParam === "0"
          ? false
          : sess && typeof sess.proxy === "boolean"
          ? sess.proxy
          : undefined;
      if (!mUrl) return jsonErr(res, 400, { error: "missing url param" });

      if (method === "HEAD") {
        res.writeHead(200, {
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-cache",
          "Content-Length": "0",
        });
        res.end();
        return;
      }

      const headers = {};
      if (ref) headers["Referer"] = ref;
      if (origin) headers["Origin"] = origin;
      if (ua) headers["User-Agent"] = ua;
      if (cookie) headers["Cookie"] = cookie;

      const reqCfg = { headers, settings: readConfig().settings, proxy: forceProxy, timeout: 10000 };
      let upstream;
      if (altUrls.length > 0) {
        const cands = [mUrl, ...altUrls];
        upstream = await Promise.any(
          cands.map(async (cu) => {
            const r = await httpLib.request(cu, reqCfg);
            if (r.status >= 400 || !r.body || !r.body.includes("#EXTM3U")) {
              throw new Error(`HTTP ${r.status}`);
            }
            return r;
          })
        ).catch(() => httpLib.request(mUrl, reqCfg));
      } else {
        upstream = await httpLib.request(mUrl, reqCfg);
      }
      if (upstream.status >= 400) {
        return jsonErr(res, upstream.status, { error: `Upstream HTTP ${upstream.status}` });
      }
      let m3u8Body = upstream.body;
      let m3u8FinalUrl = upstream.finalUrl;

      // Flatten single-variant master playlists (e.g. Bilibili HLS) in one hop to cut room-switch RTT!
      const variantLines = m3u8Body
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
      const hasStreamInf = /^#EXT-X-STREAM-INF:/im.test(m3u8Body);
      if (hasStreamInf && variantLines.length === 1) {
        try {
          const subUrl = new URL(variantLines[0], m3u8FinalUrl).href;
          const subRes = await httpLib.request(subUrl, {
            headers,
            settings: readConfig().settings,
            proxy: forceProxy,
          });
          if (subRes.status < 400 && subRes.body && subRes.body.includes("#EXTM3U")) {
            m3u8Body = subRes.body;
            m3u8FinalUrl = subRes.finalUrl;
          }
        } catch (_) {}
      }

      const rewritten = httpLib.rewriteM3u8(m3u8Body, m3u8FinalUrl, PORT, ref, forceProxy, sess ? sid : "");
      res.writeHead(200, {
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-cache",
      });
      res.end(rewritten);
      return;
    }

    // Streaming binary proxy (/api/proxy, /api/proxy/live.flv, and legacy /api/ts) with multi-CDN racing
    if (
      (pathname === "/api/proxy" || pathname.startsWith("/api/proxy/") || pathname === "/api/ts") &&
      (method === "GET" || method === "HEAD")
    ) {
      const sid = reqUrl.searchParams.get("sid") || "";
      const sess = getMediaSession(sid);
      const tUrl = reqUrl.searchParams.get("url") || (sess && sess.url) || "";
      const altUrls = !reqUrl.searchParams.get("url") && sess && Array.isArray(sess.altUrls) ? sess.altUrls : [];
      const ref =
        reqUrl.searchParams.get("ref") ||
        (sess && sess.referer) ||
        (pathname === "/api/ts" ? "https://www.acfun.cn/" : "");
      const origin = reqUrl.searchParams.get("origin") || (sess && sess.origin) || "";
      const ua = (sess && sess.ua) || "";
      const cookie = (sess && sess.cookie) || "";
      const proxyParam = reqUrl.searchParams.get("proxy");
      const forceProxy =
        proxyParam === "1"
          ? true
          : proxyParam === "0"
          ? false
          : sess && typeof sess.proxy === "boolean"
          ? sess.proxy
          : undefined;
      if (!tUrl) return jsonErr(res, 400, { error: "missing url param" });

      // Short-circuit HEAD for live FLV/TS streams locally (<1ms) instead of wasting a full upstream TLS round-trip!
      if (method === "HEAD" && (pathname.endsWith(".flv") || pathname.endsWith(".ts") || /\.flv(\?|$)/i.test(tUrl))) {
        const ct = pathname.endsWith(".ts") ? "video/mp2t" : "video/x-flv";
        res.writeHead(200, {
          "Content-Type": ct,
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-cache",
          "Content-Length": "0",
        });
        res.end();
        return;
      }

      const proxyOpts = {
        referer: ref,
        origin,
        ua,
        cookie,
        settings: readConfig().settings,
        proxy: forceProxy,
        onWinner: (host, ms) => logLine(`CDN race winner: ${host} (${ms}ms)`),
      };
      if (altUrls.length > 0 && method === "GET") {
        httpLib.streamProxyRace([tUrl, ...altUrls], req, res, proxyOpts);
      } else {
        httpLib.streamProxy(tUrl, req, res, proxyOpts);
      }
      return;
    }

    // Generic media proxy + optional master M3U8 inspect + PotPlayer launch (for Browser Extension & Console)
    if (pathname === "/api/play-media" && method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const rawUrl = String(body.url || "").trim();
      if (!/^https?:\/\//i.test(rawUrl)) {
        return jsonErr(res, 400, { error: "请提供有效的 http/https 媒体地址" });
      }
      const rawType = String(body.type || "").toLowerCase();
      const isM3u8 = rawType === "m3u8" || rawType === "hls" || /\.m3u8(\?|$)/i.test(rawUrl);
      const proxyOpt = typeof body.proxy === "boolean" ? body.proxy : undefined;
      const { sid, entry } = createMediaSession({
        referer: body.referer || body.ref || "",
        origin: body.origin || "",
        ua: body.ua || "",
        cookie: body.cookie || "",
        proxy: proxyOpt,
      });

      let playUrl;
      if (isM3u8) {
        playUrl = `http://127.0.0.1:${PORT}/api/m3u8/stream.m3u8?url=${encodeURIComponent(rawUrl)}&sid=${encodeURIComponent(sid)}`;
      } else {
        const extMatch = rawUrl.split("?")[0].match(/\.([a-z0-9]{2,5})$/i);
        const ext = extMatch && ["mp4", "flv", "webm", "mkv", "ts", "m4s", "mp3", "aac"].includes(extMatch[1].toLowerCase())
          ? extMatch[1].toLowerCase()
          : "mp4";
        playUrl = `http://127.0.0.1:${PORT}/api/proxy/video.${ext}?url=${encodeURIComponent(rawUrl)}&sid=${encodeURIComponent(sid)}`;
      }

      let qualities = [];
      let inspectError = "";
      if (body.inspect && isM3u8) {
        try {
          const headers = {};
          if (entry.referer) headers["Referer"] = entry.referer;
          if (entry.origin) headers["Origin"] = entry.origin;
          if (entry.ua) headers["User-Agent"] = entry.ua;
          if (entry.cookie) headers["Cookie"] = entry.cookie;
          const r = await httpLib.request(rawUrl, {
            headers,
            settings: readConfig().settings,
            proxy: entry.proxy,
            timeout: 12000,
          });
          if (r.status >= 400) {
            inspectError = `上游返回 HTTP ${r.status}`;
          } else {
            qualities = parseM3u8Variants(r.body, r.finalUrl, sid);
          }
        } catch (e) {
          inspectError = e.message;
        }
      }

      let launch = { ok: false };
      if (body.openPotPlayer !== false) {
        launch = openInPotPlayer(playUrl);
      }
      jsonOK(res, {
        ok: true,
        type: isM3u8 ? "m3u8" : "media",
        sid,
        playUrl,
        qualities,
        inspectError,
        launched: Boolean(launch.ok),
        launchError: launch.ok ? "" : launch.error || "",
      });
      return;
    }

    // Favorites CRUD + live status
    if (pathname === "/api/favorites" && method === "GET") {
      const cfg = readConfig();
      const withStatus = reqUrl.searchParams.get("status") === "1";
      const refresh = reqUrl.searchParams.get("refresh") === "1";
      if (!withStatus) {
        jsonOK(res, { favorites: cfg.favorites });
        return;
      }
      const checked = await Promise.all(cfg.favorites.map((f) => checkFavoriteStatus(f, refresh)));
      jsonOK(res, { favorites: checked });
      return;
    }

    if (pathname === "/api/favorites" && method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const urlStr = String(body.url || "").trim();
      if (!urlStr) return jsonErr(res, 400, { error: "url required" });

      const matched = platformModules.matchUrl(urlStr);
      const cfg = readConfig();
      const exists = cfg.favorites.find((f) => f.url === urlStr);
      if (exists) {
        if (body.name) exists.name = String(body.name).trim();
        writeConfig(cfg);
        return jsonOK(res, { ok: true, favorite: exists, duplicate: true });
      }

      const fav = {
        id: crypto.randomBytes(6).toString("hex"),
        platform: body.platform || (matched ? matched.platform : ""),
        roomId: body.roomId || (matched ? matched.id : ""),
        url: urlStr,
        name: String(body.name || "").trim() || (matched ? `${matched.platform} #${matched.id}` : urlStr),
        addedAt: Date.now(),
      };

      // Try enriching name with anchor/title if user didn't supply custom name
      if (!body.name && matched) {
        try {
          const info = await checkFavoriteStatus(fav, true);
          if (info.author) fav.name = info.author + (info.title ? " - " + info.title : "");
          else if (info.title) fav.name = info.title;
        } catch (_) {}
      }

      cfg.favorites.unshift(fav);
      writeConfig(cfg);
      jsonOK(res, { ok: true, favorite: fav });
      return;
    }

    const favDelMatch = pathname.match(/^\/api\/favorites\/([a-zA-Z0-9_-]+)$/);
    if (favDelMatch && method === "DELETE") {
      const id = favDelMatch[1];
      const cfg = readConfig();
      const before = cfg.favorites.length;
      cfg.favorites = cfg.favorites.filter((f) => f.id !== id);
      writeConfig(cfg);
      jsonOK(res, { ok: true, removed: before - cfg.favorites.length });
      return;
    }

    // Bilibili followed live rooms (auto-synced via saved Cookie)
    if (pathname === "/api/bilibili/following" && method === "GET") {
      const refresh = reqUrl.searchParams.get("refresh") === "1";
      const result = await getBilibiliFollowingLive(refresh);
      jsonOK(res, result);
      return;
    }

    // PotPlayer UrlList endpoint
    if (pathname === "/api/urllist" && method === "GET") {
      const category = reqUrl.searchParams.get("category") || "favorites";
      const forceRefresh = reqUrl.searchParams.get("refresh") === "1";
      const pad2 = (n) => String(n).padStart(2, "0");
      const formatClock = (ts) => {
        const d = new Date(ts || Date.now());
        return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
      };
      const formatBiliFollow = (item) => {
        const tag = item.area ? `B站·${item.area}` : "B站关注";
        const vw = item.viewers ? ` (${item.viewers})` : "";
        return {
          title: `[LIVE] [${tag}] ${item.author}${item.title ? " - " + item.title : ""}${vw}`,
          url: item.url,
          author: item.author,
          thumbnail: item.cover || "",
          live: true,
        };
      };

      if (category === "bilibili_following") {
        const bf = await getBilibiliFollowingLive(forceRefresh);
        const nowTs = Date.now();
        const updatedAt = formatClock(biliFollowingCache.ts || nowTs);
        if (!bf.ok) {
          jsonOK(res, {
            refreshToken: `r_${nowTs}`,
            updatedAt,
            summary: `上次刷新失败 (${updatedAt}) · 点击重试`,
            items: [
              {
                title: `[提示] ${bf.error || "获取 B站关注列表失败"}`,
                url: `http://127.0.0.1:${PORT}/login`,
                author: "LiveStream",
                thumbnail: "",
                live: false,
              },
            ],
          });
          return;
        }
        const liveItems = (bf.items || []).map(formatBiliFollow);
        jsonOK(res, {
          refreshToken: `r_${nowTs}`,
          updatedAt,
          summary: `${forceRefresh ? "已刷新" : "更新于"} ${updatedAt} · 当前 ${liveItems.length} 位主播直播中`,
          items: liveItems,
        });
        return;
      }

      const cfg = readConfig();
      let list = cfg.favorites;
      if (category !== "favorites" && category !== "online") {
        list = list.filter((f) => f.platform === category);
      }
      const checked = await Promise.all(list.map((f) => checkFavoriteStatus(f, forceRefresh)));
      let items = checked;
      if (category === "online") {
        items = checked.filter((x) => x.live);
      } else {
        items.sort((a, b) => Number(b.live) - Number(a.live));
      }
      const result = items.map((item) => {
        const badge = item.live ? "[LIVE] " : "[OFF] ";
        const label = item.author
          ? `${badge}[${item.platform}] ${item.author}${item.title ? " - " + item.title : ""}`
          : `${badge}[${item.platform || "live"}] ${item.name}`;
        return {
          title: label,
          url: item.url,
          author: item.author || item.name,
          thumbnail: item.cover || "",
          live: item.live,
        };
      });

      // Also merge currently live Bilibili followed rooms into "online"
      if (category === "online") {
        const bf = await getBilibiliFollowingLive(forceRefresh);
        if (bf && bf.ok && Array.isArray(bf.items)) {
          const existingUrls = new Set(result.map((x) => x.url));
          for (const it of bf.items) {
            if (!existingUrls.has(it.url)) {
              result.push(formatBiliFollow(it));
              existingUrls.add(it.url);
            }
          }
        }
      }

      const nowTs = Date.now();
      const updatedAt = formatClock(nowTs);
      const liveCnt = result.filter((x) => x.live).length;
      jsonOK(res, {
        refreshToken: `r_${nowTs}`,
        updatedAt,
        summary: `${forceRefresh ? "已刷新" : "更新于"} ${updatedAt} · 共 ${result.length} 项 (${liveCnt} 直播中)`,
        items: result,
      });
      return;
    }

    // Launch PotPlayer directly from Web Console
    if (pathname === "/api/open-potplayer" && method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const targetUrl = String(body.url || "").trim();
      if (!targetUrl) return jsonErr(res, 400, { error: "url required" });
      const result = openInPotPlayer(targetUrl);
      if (result.ok) jsonOK(res, result);
      else jsonErr(res, 400, result);
      return;
    }

    // Platform list & hot reload (fixed split index!)
    if (pathname === "/api/platforms" && method === "GET") {
      jsonOK(res, { platforms: platformModules.getPlatformsInfo() });
      return;
    }

    const reloadMatch = pathname.match(/^\/api\/platform\/reload\/([a-z0-9]+)$/);
    if (reloadMatch && method === "POST") {
      const name = reloadMatch[1];
      const result = platformModules.reloadPlatform(name, platformCtx);
      jsonOK(res, result);
      return;
    }

    jsonErr(res, 404, { error: "not found" });
  } catch (err) {
    logLine(`ERROR ${method} ${pathname}: ${err.message}`);
    if (!res.headersSent) jsonErr(res, 500, { error: err.message });
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Server may already be running.`);
    process.exit(1);
  }
  console.error("Server error:", err.message);
});

server.listen(PORT, "127.0.0.1", () => {
  trimLogIfNeeded(true);
  console.log("");
  console.log(`  PotPlayer LiveStream Server v${CURRENT_VERSION}`);
  console.log(`  URL:    http://localhost:${PORT}/login`);
  console.log(`  Config: ${CONFIG_FILE}`);
  const pInfo = platformModules.getPlatformsInfo();
  console.log(`  Platforms (${pInfo.length}): ${pInfo.map((p) => p.name).join(" / ")}`);
  console.log("");

  // Background pre-warm Bilibili following live list so PotPlayer URL list opens instantaneously
  setTimeout(() => {
    const ck = getPlatformCookie("bilibili");
    if (!ck) return;
    getBilibiliFollowingLive(true)
      .then((r) => {
        if (r && r.ok) {
          const count = typeof r.liveCount === "number" ? r.liveCount : (Array.isArray(r.items) ? r.items.length : 0);
          logLine(`Prewarmed bilibili_following cache (${count} live)`);
        }
      })
      .catch(() => {});
  }, 30);
});
