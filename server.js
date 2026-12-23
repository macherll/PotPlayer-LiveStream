"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const httpLib = require("./lib/http");
const {
  ALL_PLATFORMS,
  detectPotPlayerExe,
  isSafePotPlayerPath,
  createConfigStore,
} = require("./lib/config");
const { createLogger } = require("./lib/logger");
const { createMediaSessionStore } = require("./lib/mediaSession");
const { createBiliAuth } = require("./lib/biliAuth");
const { createFavoritesService } = require("./lib/favorites");
const security = require("./lib/security");
const platformModules = require("./platforms");

const DIR = __dirname;
const CURRENT_VERSION = "3.1.0";
const MAX_BODY_BYTES = 2 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;

    req.on("data", (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        req.pause();
        reject(new HttpError(413, "请求体过大"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}

async function readJsonBody(req) {
  const raw = (await readBody(req)).trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (_) {
    throw new HttpError(400, "请求体不是有效的 JSON");
  }
}

function formatClock(ts) {
  const d = new Date(ts || Date.now());
  const pad2 = (n) => String(n).padStart(2, "0");
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function createAppServer(options = {}) {
  const initialPort = options.port !== undefined ? options.port : parseInt(process.env.PORT || "3001", 10);
  const blockLoopbackProxy = options.blockLoopbackProxy !== false;
  const spawnFn = options.spawnFn || spawn;
  const existsSyncFn = options.existsSyncFn || fs.existsSync;

  const configStore = options.configStore || createConfigStore({ dir: DIR, configFile: options.configFile });
  const logger = options.logger || createLogger({ logFile: options.logFile, silent: Boolean(options.silentLog) });
  configStore.initConfig();

  let server;
  function getBoundPort() {
    if (server && server.listening) {
      const addr = server.address();
      if (addr && typeof addr === "object" && addr.port) return addr.port;
    }
    return initialPort || 3001;
  }

  const mediaStore = createMediaSessionStore({ getPort: getBoundPort });
  const biliAuth = createBiliAuth({ httpLib, configStore });

  const platformCtx = {
    get PORT() {
      return getBoundPort();
    },
    UA: httpLib.DEFAULT_UA,
    request: (u, opts) => httpLib.request(u, Object.assign({ settings: configStore.readConfig().settings }, opts || {})),
    httpsGet: (u, headers, extra) =>
      httpLib.request(
        u,
        Object.assign({ method: "GET", headers: headers || {}, settings: configStore.readConfig().settings }, extra || {})
      ),
    httpsPostJSON: (u, headers, body, extra) =>
      httpLib.request(
        u,
        Object.assign(
          {
            method: "POST",
            headers: Object.assign({ "Content-Type": "application/json" }, headers || {}),
            body,
            settings: configStore.readConfig().settings,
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
            settings: configStore.readConfig().settings,
          },
          extra || {}
        )
      ),
    readConfig: () => {
      const cfg = configStore.readConfig();
      return Object.assign({}, cfg.platforms, { _full: cfg, settings: cfg.settings });
    },
    getCookie: configStore.getPlatformCookie,
    getSettings: () => configStore.readConfig().settings,
    rankCdnUrls: httpLib.rankCdnUrls,
    makeM3u8ProxyUrl: (targetUrl, ref, forceProxy, altUrls) => {
      const port = getBoundPort();
      if (Array.isArray(altUrls) && altUrls.length > 0) {
        const { sid } = mediaStore.createMediaSession({
          url: targetUrl,
          altUrls,
          referer: ref || "",
          proxy: forceProxy,
        });
        return `http://127.0.0.1:${port}/api/m3u8/live.m3u8?sid=${encodeURIComponent(sid)}`;
      }
      let u = `http://127.0.0.1:${port}/api/m3u8?url=${encodeURIComponent(targetUrl)}`;
      if (ref) u += `&ref=${encodeURIComponent(ref)}`;
      if (forceProxy !== undefined) u += `&proxy=${forceProxy ? "1" : "0"}`;
      return u;
    },
    makeStreamProxyUrl: (targetUrl, ref, forceProxy, fileName, altUrls, refreshUrls) => {
      const port = getBoundPort();
      const seg = fileName ? "/" + encodeURIComponent(fileName) : "";
      if ((Array.isArray(altUrls) && altUrls.length > 0) || typeof refreshUrls === "function") {
        const { sid } = mediaStore.createMediaSession({
          url: targetUrl,
          altUrls: Array.isArray(altUrls) ? altUrls : [],
          referer: ref || "",
          proxy: forceProxy,
          refreshUrls,
        });
        return `http://127.0.0.1:${port}/api/proxy${seg}?sid=${encodeURIComponent(sid)}`;
      }
      let u = `http://127.0.0.1:${port}/api/proxy${seg}?url=${encodeURIComponent(targetUrl)}`;
      if (ref) u += `&ref=${encodeURIComponent(ref)}`;
      if (forceProxy !== undefined) u += `&proxy=${forceProxy ? "1" : "0"}`;
      return u;
    },
  };

  if (!options.skipLoadPlatforms) {
    platformModules.loadAll(platformCtx);
  }
  const favoritesSvc = createFavoritesService({ platformModules });

  function sendJson(req, res, code, data) {
    const headers = Object.assign(
      { "Content-Type": "application/json; charset=utf-8" },
      security.getCorsHeaders(req, getBoundPort())
    );
    res.writeHead(code, headers);
    res.end(JSON.stringify(data));
  }

  function openInPotPlayer(targetUrl) {
    const urlCheck = security.isSafeHttpUrl(targetUrl, { blockLoopback: false });
    if (!urlCheck.ok) {
      return { ok: false, error: urlCheck.error };
    }
    const cfg = configStore.readConfig();
    const exe = cfg.settings.potplayerPath || detectPotPlayerExe();
    const pathCheck = isSafePotPlayerPath(exe);
    if (!exe || !pathCheck.ok) {
      return {
        ok: false,
        error: pathCheck.ok
          ? "未找到 PotPlayer 可执行文件，请在设置中填写 PotPlayerMini64.exe 路径"
          : pathCheck.error,
      };
    }
    if (!existsSyncFn(exe)) {
      return { ok: false, error: "未找到 PotPlayer 可执行文件，请在设置中填写正确的 PotPlayerMini64.exe 路径" };
    }
    try {
      const child = spawnFn(exe, [urlCheck.url], { detached: true, stdio: "ignore" });
      if (child && typeof child.unref === "function") child.unref();
      return { ok: true, exe, url: urlCheck.url };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  server = http.createServer(async (req, res) => {
    const port = getBoundPort();
    const reqUrl = new URL(req.url, `http://127.0.0.1:${port}`);
    const pathname = reqUrl.pathname;
    const method = req.method.toUpperCase();

    const access = security.checkApiAccess(req, port);
    if (!access.ok) {
      return sendJson(req, res, access.status, { error: access.error });
    }

    if (!pathname.startsWith("/api/proxy") && !pathname.startsWith("/api/ts")) {
      logger.logLine(`${method} ${pathname}${reqUrl.search ? reqUrl.search.slice(0, 120) : ""}`);
    }

    if (method === "OPTIONS") {
      res.writeHead(
        204,
        Object.assign(
          {
            "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
          },
          security.getCorsHeaders(req, port)
        )
      );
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

      // Health & status
      if ((pathname === "/api/version" || pathname === "/api/status") && method === "GET") {
        const cfg = configStore.readConfig();
        const cookies = {};
        for (const p of ALL_PLATFORMS) {
          cookies[p] = Boolean(cfg.platforms[p] && cfg.platforms[p].cookie);
        }
        return sendJson(req, res, 200, {
          ok: true,
          version: CURRENT_VERSION,
          port,
          configFile: configStore.configFile,
          proxy: cfg.settings.proxyEnabled ? cfg.settings.proxy : "disabled",
          potplayerPath: cfg.settings.potplayerPath,
          platforms: platformModules.getPlatformsInfo(),
          cookies,
          favoritesCount: cfg.favorites.length,
        });
      }

      // Config GET / POST
      if (pathname === "/api/config" && method === "GET") {
        const cfg = configStore.readConfig();
        return sendJson(
          req,
          res,
          200,
          Object.assign({}, cfg.platforms, { settings: cfg.settings, favorites: cfg.favorites })
        );
      }

      if (pathname === "/api/settings" && method === "POST") {
        const body = await readJsonBody(req);
        const cfg = configStore.readConfig();
        if (typeof body.proxy === "string") {
          const proxyVal = body.proxy.trim();
          if (proxyVal) {
            const proxyCheck = security.isSafeHttpUrl(proxyVal, { blockLoopback: false });
            if (!proxyCheck.ok) {
              return sendJson(req, res, 400, { error: "代理地址格式无效，请使用 http:// 或 https:// 开头" });
            }
          }
          cfg.settings.proxy = proxyVal;
        }
        if (typeof body.proxyEnabled === "boolean") cfg.settings.proxyEnabled = body.proxyEnabled;
        if (Array.isArray(body.proxyDomains)) {
          cfg.settings.proxyDomains = body.proxyDomains.map((s) => String(s).trim()).filter(Boolean);
        }
        if (typeof body.potplayerPath === "string") {
          const pathCheck = isSafePotPlayerPath(body.potplayerPath);
          if (!pathCheck.ok) {
            return sendJson(req, res, 400, { error: pathCheck.error });
          }
          cfg.settings.potplayerPath = pathCheck.value;
        }
        const saved = configStore.writeConfig(cfg);
        return sendJson(req, res, 200, { ok: true, settings: saved.settings });
      }

      if (pathname === "/api/config" && method === "POST") {
        const parsed = await readJsonBody(req);
        const cfg = configStore.readConfig();
        for (const k of ALL_PLATFORMS) {
          if (parsed[k] && typeof parsed[k] === "object" && parsed[k].cookie !== undefined) {
            cfg.platforms[k].cookie = String(parsed[k].cookie).trim();
          }
        }
        configStore.writeConfig(cfg);
        return sendJson(req, res, 200, { ok: true });
      }

      // Per-platform cookie save
      const ckMatch = pathname.match(/^\/api\/cookie\/([a-z0-9]+)$/);
      if (ckMatch && method === "POST") {
        const plat = ckMatch[1];
        if (!ALL_PLATFORMS.includes(plat)) return sendJson(req, res, 400, { error: "unknown platform" });
        const raw = (await readBody(req)).trim();
        let cookie = raw;
        try {
          const j = JSON.parse(raw);
          if (j && typeof j.cookie === "string") cookie = j.cookie.trim();
        } catch (_) {}
        const cfg = configStore.readConfig();
        cfg.platforms[plat].cookie = cookie;
        configStore.writeConfig(cfg);
        return sendJson(req, res, 200, { ok: true });
      }

      // Bilibili QR login
      if (pathname === "/api/qr/bilibili" && method === "GET") {
        const mode = reqUrl.searchParams.get("mode") || "web";
        const r = await biliAuth.biliGetQR(mode);
        return sendJson(req, res, 200, r);
      }

      if (pathname === "/api/qr/bilibili/poll" && method === "GET") {
        const key = reqUrl.searchParams.get("key") || "";
        const mode = reqUrl.searchParams.get("mode") || "web";
        if (!key) return sendJson(req, res, 400, { error: "missing key" });
        const r = await biliAuth.biliPollQR(key, mode);
        return sendJson(req, res, 200, r);
      }

      // Stream parsing by platform + id
      const streamMatch = pathname.match(/^\/api\/stream\/([a-z0-9]+)\/([0-9a-zA-Z_.-]+)$/);
      if (streamMatch && method === "GET") {
        const plat = streamMatch[1];
        const rid = streamMatch[2];
        const p = platformModules.platforms[plat];
        if (!p || !p._instance) return sendJson(req, res, 404, { error: "unknown platform: " + plat });
        const fn =
          plat === "acfun" && rid.startsWith("ac") && p._instance.getVideo
            ? p._instance.getVideo
            : plat === "bilibili" && rid.startsWith("BV") && p._instance.getVideo
            ? p._instance.getVideo
            : p._instance.getStream;
        if (!fn) return sendJson(req, res, 400, { error: "no handler for " + plat });
        const r = await fn(rid);
        if (r && r.url) return sendJson(req, res, 200, r);
        return sendJson(req, res, 400, r || { error: "stream not found" });
      }

      // Auto-detect URL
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
        if (!targetUrl) return sendJson(req, res, 400, { error: "missing url" });
        const urlCheck = security.isSafeHttpUrl(targetUrl, { blockLoopback: blockLoopbackProxy });
        if (!urlCheck.ok) return sendJson(req, res, 400, { error: urlCheck.error });
        const r = await platformModules.detectAndPlay(urlCheck.url, platformCtx);
        if (r && r.url) return sendJson(req, res, 200, r);
        return sendJson(req, res, 400, r || { error: "stream not found" });
      }

      // M3U8 proxy & rewriter
      if ((pathname === "/api/m3u8" || pathname.startsWith("/api/m3u8/")) && (method === "GET" || method === "HEAD")) {
        const sid = reqUrl.searchParams.get("sid") || "";
        const sess = mediaStore.getMediaSession(sid);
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
        if (!mUrl) return sendJson(req, res, 400, { error: "missing url param" });
        const urlCheck = security.isSafeHttpUrl(mUrl, { blockLoopback: blockLoopbackProxy });
        if (!urlCheck.ok) return sendJson(req, res, 400, { error: urlCheck.error });

        if (method === "HEAD") {
          res.writeHead(
            200,
            Object.assign(
              {
                "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
                "Cache-Control": "no-cache",
                "Content-Length": "0",
              },
              security.getCorsHeaders(req, port)
            )
          );
          res.end();
          return;
        }

        const headers = {};
        if (ref) headers["Referer"] = ref;
        if (origin) headers["Origin"] = origin;
        if (ua) headers["User-Agent"] = ua;
        if (cookie) headers["Cookie"] = cookie;

        const reqCfg = { headers, settings: configStore.readConfig().settings, proxy: forceProxy, timeout: 10000 };
        const safeAlts = altUrls.filter((u) => security.isSafeHttpUrl(u, { blockLoopback: blockLoopbackProxy }).ok);
        let upstream;
        if (safeAlts.length > 0) {
          const cands = [urlCheck.url, ...safeAlts];
          upstream = await Promise.any(
            cands.map(async (cu) => {
              const r = await httpLib.request(cu, reqCfg);
              if (r.status >= 400 || !r.body || !r.body.includes("#EXTM3U")) {
                throw new Error(`HTTP ${r.status}`);
              }
              return r;
            })
          ).catch(() => httpLib.request(urlCheck.url, reqCfg));
        } else {
          upstream = await httpLib.request(urlCheck.url, reqCfg);
        }
        if (upstream.status >= 400) {
          return sendJson(req, res, upstream.status, { error: `Upstream HTTP ${upstream.status}` });
        }
        let m3u8Body = upstream.body;
        let m3u8FinalUrl = upstream.finalUrl;

        // Flatten single-variant master playlists in one hop
        const variantLines = m3u8Body
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith("#"));
        const hasStreamInf = /^#EXT-X-STREAM-INF:/im.test(m3u8Body);
        if (hasStreamInf && variantLines.length === 1) {
          try {
            const subUrl = new URL(variantLines[0], m3u8FinalUrl).href;
            if (security.isSafeHttpUrl(subUrl, { blockLoopback: blockLoopbackProxy }).ok) {
              const subRes = await httpLib.request(subUrl, {
                headers,
                settings: configStore.readConfig().settings,
                proxy: forceProxy,
              });
              if (subRes.status < 400 && subRes.body && subRes.body.includes("#EXTM3U")) {
                m3u8Body = subRes.body;
                m3u8FinalUrl = subRes.finalUrl;
              }
            }
          } catch (_) {}
        }

        const rewritten = httpLib.rewriteM3u8(m3u8Body, m3u8FinalUrl, port, ref, forceProxy, sess ? sid : "");
        res.writeHead(
          200,
          Object.assign(
            {
              "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
              "Cache-Control": "no-cache",
            },
            security.getCorsHeaders(req, port)
          )
        );
        res.end(rewritten);
        return;
      }

      // Streaming binary proxy
      if (
        (pathname === "/api/proxy" || pathname.startsWith("/api/proxy/") || pathname === "/api/ts") &&
        (method === "GET" || method === "HEAD")
      ) {
        const sid = reqUrl.searchParams.get("sid") || "";
        const sess = mediaStore.getMediaSession(sid);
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
        if (!tUrl) return sendJson(req, res, 400, { error: "missing url param" });
        const urlCheck = security.isSafeHttpUrl(tUrl, { blockLoopback: blockLoopbackProxy });
        if (!urlCheck.ok) return sendJson(req, res, 400, { error: urlCheck.error });

        const corsHeaders = security.getCorsHeaders(req, port);
        if (method === "HEAD" && (pathname.endsWith(".flv") || pathname.endsWith(".ts") || /\.flv(\?|$)/i.test(tUrl))) {
          const ct = pathname.endsWith(".ts") ? "video/mp2t" : "video/x-flv";
          res.writeHead(
            200,
            Object.assign(
              {
                "Content-Type": ct,
                "Cache-Control": "no-cache",
                "Content-Length": "0",
              },
              corsHeaders
            )
          );
          res.end();
          return;
        }

        const proxyOpts = {
          referer: ref,
          origin,
          ua,
          cookie,
          settings: configStore.readConfig().settings,
          proxy: forceProxy,
          corsHeaders,
          onWinner: (host, ms) => {
            httpLib.recordCdnWin(host, ms);
            logger.logLine(`CDN race winner: ${host} (${ms}ms)`);
          },
          onCandidateFail: (host) => {
            httpLib.recordCdnFail(host);
          },
        };
        const safeAlts = altUrls.filter((u) => security.isSafeHttpUrl(u, { blockLoopback: blockLoopbackProxy }).ok);

        if (sess && typeof sess.refreshUrls === "function" && method === "GET") {
          proxyOpts.onAllFailed = (firstErrors) => {
            Promise.resolve()
              .then(() => sess.refreshUrls())
              .then((freshList) => {
                const validFresh = (freshList || []).filter(
                  (u) => security.isSafeHttpUrl(u, { blockLoopback: blockLoopbackProxy }).ok
                );
                if (validFresh.length === 0) {
                  if (!res.headersSent) {
                    sendJson(req, res, 502, { error: (firstErrors || []).join(" ; ") || "All CDNs failed" });
                  }
                  return;
                }
                sess.url = validFresh[0];
                sess.altUrls = validFresh.slice(1);
                logger.logLine(`Auto-refreshed expired CDN URLs (${validFresh.length} candidates)`);
                const retryOpts = Object.assign({}, proxyOpts, { onAllFailed: null });
                if (validFresh.length > 1) {
                  httpLib.streamProxyRace(validFresh, req, res, retryOpts);
                } else {
                  httpLib.streamProxy(validFresh[0], req, res, retryOpts);
                }
              })
              .catch(() => {
                if (!res.headersSent) {
                  sendJson(req, res, 502, { error: (firstErrors || []).join(" ; ") || "All CDNs failed" });
                }
              });
          };
        }

        if (safeAlts.length > 0 && method === "GET") {
          httpLib.streamProxyRace([urlCheck.url, ...safeAlts], req, res, proxyOpts);
        } else {
          httpLib.streamProxy(urlCheck.url, req, res, proxyOpts);
        }
        return;
      }

      // Lazy on-demand Bilibili quality stream endpoint (keeps room switch at 1 RTT!)
      if (
        (pathname === "/api/bilibili/play" || pathname.startsWith("/api/bilibili/play/")) &&
        (method === "GET" || method === "HEAD")
      ) {
        const roomId = reqUrl.searchParams.get("roomId") || "";
        const qn = parseInt(reqUrl.searchParams.get("qn") || "10000", 10) || 10000;
        if (!/^[0-9]+$/.test(roomId)) return sendJson(req, res, 400, { error: "invalid roomId" });

        const corsHeaders = security.getCorsHeaders(req, port);
        if (method === "HEAD") {
          res.writeHead(
            200,
            Object.assign(
              {
                "Content-Type": "video/x-flv",
                "Cache-Control": "no-cache",
                "Content-Length": "0",
              },
              corsHeaders
            )
          );
          res.end();
          return;
        }

        const mod = platformModules.platforms["bilibili"];
        if (!mod || !mod._instance || typeof mod._instance.resolveQualityUrls !== "function") {
          return sendJson(req, res, 503, { error: "B站模块未就绪" });
        }
        const resolved = await mod._instance.resolveQualityUrls(roomId, qn);
        if (!resolved || !resolved.urls || resolved.urls.length === 0) {
          return sendJson(req, res, 404, { error: "未能获取该清晰度直播流" });
        }
        const safeUrls = resolved.urls
          .filter((u) => security.isSafeHttpUrl(u, { blockLoopback: blockLoopbackProxy }).ok)
          .slice(0, 3);
        if (safeUrls.length === 0) {
          return sendJson(req, res, 502, { error: "无可用直播流地址" });
        }

        if (/\.m3u8(\?|$)/i.test(safeUrls[0])) {
          const upstream = await httpLib.request(safeUrls[0], {
            headers: { Referer: "https://live.bilibili.com/" },
            settings: configStore.readConfig().settings,
            proxy: false,
            timeout: 10000,
          });
          if (upstream.status >= 400) {
            return sendJson(req, res, upstream.status, { error: `Upstream HTTP ${upstream.status}` });
          }
          const rewritten = httpLib.rewriteM3u8(
            upstream.body,
            upstream.finalUrl,
            port,
            "https://live.bilibili.com/",
            false,
            ""
          );
          res.writeHead(
            200,
            Object.assign({ "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8", "Cache-Control": "no-cache" }, corsHeaders)
          );
          res.end(rewritten);
          return;
        }

        const proxyOpts = {
          referer: "https://live.bilibili.com/",
          settings: configStore.readConfig().settings,
          proxy: false,
          corsHeaders,
          onWinner: (host, ms) => {
            httpLib.recordCdnWin(host, ms);
            logger.logLine(`Bili qn=${qn} CDN winner: ${host} (${ms}ms)`);
          },
          onCandidateFail: (host) => httpLib.recordCdnFail(host),
        };
        if (safeUrls.length > 1) {
          httpLib.streamProxyRace(safeUrls, req, res, proxyOpts);
        } else {
          httpLib.streamProxy(safeUrls[0], req, res, proxyOpts);
        }
        return;
      }

      // Generic media proxy + optional master M3U8 inspect + PotPlayer launch
      if (pathname === "/api/play-media" && method === "POST") {
        const body = await readJsonBody(req);
        const urlCheck = security.isSafeHttpUrl(body.url, { blockLoopback: blockLoopbackProxy });
        if (!urlCheck.ok) {
          return sendJson(req, res, 400, { error: "请提供有效的外部 http/https 媒体地址" });
        }
        const rawUrl = urlCheck.url;
        const rawType = String(body.type || "").toLowerCase();
        const isM3u8 = rawType === "m3u8" || rawType === "hls" || /\.m3u8(\?|$)/i.test(rawUrl);
        const proxyOpt = typeof body.proxy === "boolean" ? body.proxy : undefined;
        const { sid, entry } = mediaStore.createMediaSession({
          referer: body.referer || body.ref || "",
          origin: body.origin || "",
          ua: body.ua || "",
          cookie: body.cookie || "",
          proxy: proxyOpt,
        });

        let playUrl;
        if (isM3u8) {
          playUrl = `http://127.0.0.1:${port}/api/m3u8/stream.m3u8?url=${encodeURIComponent(rawUrl)}&sid=${encodeURIComponent(sid)}`;
        } else {
          const extMatch = rawUrl.split("?")[0].match(/\.([a-z0-9]{2,5})$/i);
          const ext =
            extMatch && ["mp4", "flv", "webm", "mkv", "ts", "m4s", "mp3", "aac"].includes(extMatch[1].toLowerCase())
              ? extMatch[1].toLowerCase()
              : "mp4";
          playUrl = `http://127.0.0.1:${port}/api/proxy/video.${ext}?url=${encodeURIComponent(rawUrl)}&sid=${encodeURIComponent(sid)}`;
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
              settings: configStore.readConfig().settings,
              proxy: entry.proxy,
              timeout: 12000,
            });
            if (r.status >= 400) {
              inspectError = `上游返回 HTTP ${r.status}`;
            } else {
              qualities = mediaStore.parseM3u8Variants(r.body, r.finalUrl, sid);
            }
          } catch (e) {
            inspectError = e.message;
          }
        }

        let launch = { ok: false };
        if (body.openPotPlayer !== false) {
          launch = openInPotPlayer(playUrl);
        }
        return sendJson(req, res, 200, {
          ok: true,
          type: isM3u8 ? "m3u8" : "media",
          sid,
          playUrl,
          qualities,
          inspectError,
          launched: Boolean(launch.ok),
          launchError: launch.ok ? "" : launch.error || "",
        });
      }

      // Favorites CRUD + live status
      if (pathname === "/api/favorites" && method === "GET") {
        const cfg = configStore.readConfig();
        const withStatus = reqUrl.searchParams.get("status") === "1";
        const refresh = reqUrl.searchParams.get("refresh") === "1";
        if (!withStatus) {
          return sendJson(req, res, 200, { favorites: cfg.favorites });
        }
        const checked = await Promise.all(cfg.favorites.map((f) => favoritesSvc.checkFavoriteStatus(f, refresh)));
        return sendJson(req, res, 200, { favorites: checked });
      }

      if (pathname === "/api/favorites" && method === "POST") {
        const body = await readJsonBody(req);
        const urlStr = String(body.url || "").trim();
        if (!urlStr) return sendJson(req, res, 400, { error: "url required" });
        const urlCheck = security.isSafeHttpUrl(urlStr, { blockLoopback: false });
        if (!urlCheck.ok) return sendJson(req, res, 400, { error: urlCheck.error });

        const matched = platformModules.matchUrl(urlStr);
        const cfg = configStore.readConfig();
        const exists = cfg.favorites.find((f) => f.url === urlStr);
        if (exists) {
          if (body.name) exists.name = String(body.name).trim();
          configStore.writeConfig(cfg);
          return sendJson(req, res, 200, { ok: true, favorite: exists, duplicate: true });
        }

        const fav = {
          id: crypto.randomBytes(6).toString("hex"),
          platform: body.platform || (matched ? matched.platform : ""),
          roomId: body.roomId || (matched ? matched.id : ""),
          url: urlStr,
          name: String(body.name || "").trim() || (matched ? `${matched.platform} #${matched.id}` : urlStr),
          addedAt: Date.now(),
        };

        if (!body.name && matched) {
          try {
            const info = await favoritesSvc.checkFavoriteStatus(fav, true);
            if (info.author) fav.name = info.author + (info.title ? " - " + info.title : "");
            else if (info.title) fav.name = info.title;
          } catch (_) {}
        }

        cfg.favorites.unshift(fav);
        configStore.writeConfig(cfg);
        return sendJson(req, res, 200, { ok: true, favorite: fav });
      }

      const favDelMatch = pathname.match(/^\/api\/favorites\/([a-zA-Z0-9_-]+)$/);
      if (favDelMatch && method === "DELETE") {
        const id = favDelMatch[1];
        const cfg = configStore.readConfig();
        const before = cfg.favorites.length;
        cfg.favorites = cfg.favorites.filter((f) => f.id !== id);
        configStore.writeConfig(cfg);
        return sendJson(req, res, 200, { ok: true, removed: before - cfg.favorites.length });
      }

      // Bilibili followed live rooms
      if (pathname === "/api/bilibili/following" && method === "GET") {
        const refresh = reqUrl.searchParams.get("refresh") === "1";
        const result = await favoritesSvc.getBilibiliFollowingLive(refresh);
        return sendJson(req, res, 200, result);
      }

      // PotPlayer UrlList endpoint
      if (pathname === "/api/urllist" && method === "GET") {
        const category = reqUrl.searchParams.get("category") || "favorites";
        const forceRefresh = reqUrl.searchParams.get("refresh") === "1";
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
          const bf = await favoritesSvc.getBilibiliFollowingLive(forceRefresh);
          const nowTs = Date.now();
          const updatedAt = formatClock(favoritesSvc.getBiliFollowingUpdatedAt() || nowTs);
          if (!bf.ok) {
            return sendJson(req, res, 200, {
              refreshToken: `r_${nowTs}`,
              updatedAt,
              summary: `上次刷新失败 (${updatedAt}) · 点击重试`,
              items: [
                {
                  title: `[提示] ${bf.error || "获取 B站关注列表失败"}`,
                  url: `http://127.0.0.1:${port}/login`,
                  author: "LiveStream",
                  thumbnail: "",
                  live: false,
                },
              ],
            });
          }
          const liveItems = (bf.items || []).map(formatBiliFollow);
          return sendJson(req, res, 200, {
            refreshToken: `r_${nowTs}`,
            updatedAt,
            summary: `${forceRefresh ? "已刷新" : "更新于"} ${updatedAt} · 当前 ${liveItems.length} 位主播直播中`,
            items: liveItems,
          });
        }

        const cfg = configStore.readConfig();
        let list = cfg.favorites;
        if (category !== "favorites" && category !== "online") {
          list = list.filter((f) => f.platform === category);
        }
        const checked = await Promise.all(list.map((f) => favoritesSvc.checkFavoriteStatus(f, forceRefresh)));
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

        if (category === "online") {
          const bf = await favoritesSvc.getBilibiliFollowingLive(forceRefresh);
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
        return sendJson(req, res, 200, {
          refreshToken: `r_${nowTs}`,
          updatedAt,
          summary: `${forceRefresh ? "已刷新" : "更新于"} ${updatedAt} · 共 ${result.length} 项 (${liveCnt} 直播中)`,
          items: result,
        });
      }

      // Launch PotPlayer directly
      if (pathname === "/api/open-potplayer" && method === "POST") {
        const body = await readJsonBody(req);
        const targetUrl = String(body.url || "").trim();
        if (!targetUrl) return sendJson(req, res, 400, { error: "url required" });
        const result = openInPotPlayer(targetUrl);
        if (result.ok) return sendJson(req, res, 200, result);
        return sendJson(req, res, 400, result);
      }

      // Platform list & hot reload
      if (pathname === "/api/platforms" && method === "GET") {
        return sendJson(req, res, 200, { platforms: platformModules.getPlatformsInfo() });
      }

      const reloadMatch = pathname.match(/^\/api\/platform\/reload\/([a-z0-9]+)$/);
      if (reloadMatch && method === "POST") {
        const name = reloadMatch[1];
        const result = platformModules.reloadPlatform(name, platformCtx);
        return sendJson(req, res, 200, result);
      }

      return sendJson(req, res, 404, { error: "not found" });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      logger.logLine(`ERROR ${status} ${method} ${pathname}: ${err.message}`);
      if (!res.headersSent) sendJson(req, res, status, { error: err.message });
    }
  });

  return {
    server,
    configStore,
    logger,
    mediaStore,
    favoritesSvc,
    platformCtx,
    openInPotPlayer,
  };
}

if (require.main === module) {
  const PORT = parseInt(process.env.PORT || "3001", 10);
  const { server, configStore, logger, favoritesSvc } = createAppServer({ port: PORT });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`Port ${PORT} is already in use. Server may already be running.`);
      process.exit(1);
    }
    console.error("Server error:", err.message);
  });

  server.listen(PORT, "127.0.0.1", () => {
    logger.trimLogIfNeeded(true);
    console.log("");
    console.log(`  PotPlayer LiveStream Server v${CURRENT_VERSION}`);
    console.log(`  URL:    http://127.0.0.1:${PORT}/login`);
    console.log(`  Config: ${configStore.configFile}`);
    const pInfo = platformModules.getPlatformsInfo();
    console.log(`  Platforms (${pInfo.length}): ${pInfo.map((p) => p.name).join(" / ")}`);
    console.log("");

    setTimeout(() => {
      const ck = configStore.getPlatformCookie("bilibili");
      if (!ck) return;
      favoritesSvc
        .getBilibiliFollowingLive(true)
        .then((r) => {
          if (r && r.ok) {
            const count = typeof r.liveCount === "number" ? r.liveCount : Array.isArray(r.items) ? r.items.length : 0;
            logger.logLine(`Prewarmed bilibili_following cache (${count} live)`);
          }
        })
        .catch(() => {});
    }, 30);
  });
}

module.exports = {
  CURRENT_VERSION,
  HttpError,
  createAppServer,
};
