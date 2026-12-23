"use strict";

const http = require("http");
const https = require("https");
const dns = require("dns");
const zlib = require("zlib");
const HttpsProxyAgent = require("https-proxy-agent");

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DNS_CACHE_TTL_MS = 120 * 1000;
const DNS_CACHE_MAX = 256;
const dnsCache = new Map();

function cachedLookup(hostname, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof opts === "function") {
    cb = opts;
    opts = {};
  }
  const family = (opts && opts.family) || 0;
  const all = Boolean(opts && opts.all);
  const key = `${hostname}|${family}|${all ? 1 : 0}`;
  const cached = dnsCache.get(key);
  if (cached && Date.now() - cached.ts < DNS_CACHE_TTL_MS) {
    if (all) {
      return process.nextTick(() => cb(null, cached.value));
    }
    return process.nextTick(() => cb(null, cached.value.address, cached.value.family));
  }

  dns.lookup(hostname, opts || {}, (err, address, resFamily) => {
    if (err) return cb(err);
    if (dnsCache.size >= DNS_CACHE_MAX) {
      const oldestKey = dnsCache.keys().next().value;
      if (oldestKey) dnsCache.delete(oldestKey);
    }
    if (all) {
      dnsCache.set(key, { ts: Date.now(), value: address });
      return cb(null, address);
    }
    dnsCache.set(key, { ts: Date.now(), value: { address, family: resFamily } });
    return cb(null, address, resFamily);
  });
}

const keepAliveHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 48,
  maxFreeSockets: 16,
  lookup: cachedLookup,
});

const keepAliveHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 48,
  maxFreeSockets: 16,
  maxCachedSessions: 128,
  lookup: cachedLookup,
});

// Dedicated agent for long-lived FLV streams: keepAlive=false avoids socket pool contention,
// while maxCachedSessions enables 1-RTT TLS session resumption across room switches!
const streamHttpsAgent = new https.Agent({
  keepAlive: false,
  maxCachedSessions: 128,
  lookup: cachedLookup,
});

const streamHttpAgent = new http.Agent({
  keepAlive: false,
  lookup: cachedLookup,
});

const MAX_PROXY_AGENTS = 16;
const proxyAgentCache = new Map();

// Lightweight CDN host latency & health tracker (EWMA) to prioritize fast nodes on room switches
const CDN_STATS_TTL_MS = 10 * 60 * 1000;
const CDN_FAIL_DECAY_MS = 60 * 1000;
const cdnHostStats = new Map();

function recordCdnWin(host, ms) {
  if (!host) return;
  const h = String(host).toLowerCase();
  const prev = cdnHostStats.get(h);
  const latency = Math.max(1, Number(ms) || 1);
  const ewmaMs = prev && prev.ewmaMs ? prev.ewmaMs * 0.6 + latency * 0.4 : latency;
  cdnHostStats.set(h, {
    ewmaMs,
    fails: 0,
    lastWinTs: Date.now(),
    lastFailTs: prev ? prev.lastFailTs : 0,
  });
  if (cdnHostStats.size > 200) {
    const oldest = cdnHostStats.keys().next().value;
    if (oldest) cdnHostStats.delete(oldest);
  }
}

function recordCdnFail(host) {
  if (!host) return;
  const h = String(host).toLowerCase();
  const prev = cdnHostStats.get(h) || { ewmaMs: 0, fails: 0, lastWinTs: 0, lastFailTs: 0 };
  cdnHostStats.set(h, {
    ewmaMs: prev.ewmaMs,
    fails: prev.fails + 1,
    lastWinTs: prev.lastWinTs,
    lastFailTs: Date.now(),
  });
}

function scoreCdnUrl(urlStr, originalIndex) {
  let host = "";
  try {
    host = new URL(urlStr).hostname.toLowerCase();
  } catch (_) {
    return 100000 + originalIndex;
  }
  const now = Date.now();
  let score = 200 + originalIndex * 15;
  // Slightly deprioritize overseas nodes (e.g. d1--ov-gotcha) in favor of domestic edge nodes
  if (/(^|[.-])ov[-.]/.test(host)) score += 180;
  // Slightly reward direct regional edge nodes over generic gotcha relays when cold
  if (/^cn-[a-z]+-[a-z]+-\d+/.test(host)) score -= 20;

  const st = cdnHostStats.get(host);
  if (st && now - Math.max(st.lastWinTs, st.lastFailTs) < CDN_STATS_TTL_MS) {
    if (st.ewmaMs > 0) {
      score = st.ewmaMs + (/(^|[.-])ov[-.]/.test(host) ? 120 : 0);
    }
    if (st.fails > 0 && now - st.lastFailTs < CDN_FAIL_DECAY_MS) {
      score += st.fails * 2000;
    }
  }
  return score;
}

function rankCdnUrls(urls) {
  if (!Array.isArray(urls) || urls.length <= 1) return Array.isArray(urls) ? urls.slice() : [];
  const indexed = urls.map((url, idx) => ({ url, score: scoreCdnUrl(url, idx), idx }));
  indexed.sort((a, b) => a.score - b.score || a.idx - b.idx);
  return indexed.map((x) => x.url);
}

function clearCdnStats() {
  cdnHostStats.clear();
}

function shouldUseProxy(urlStr, settings, forceProxy) {
  if (forceProxy === false) return false;
  if (!settings || !settings.proxy || !settings.proxyEnabled) return false;
  if (forceProxy === true) return true;
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    const domains = Array.isArray(settings.proxyDomains) ? settings.proxyDomains : [];
    return domains.some((d) => {
      const clean = String(d || "").trim().toLowerCase();
      return clean && (host === clean || host.endsWith("." + clean) || host.includes(clean));
    });
  } catch (_) {
    return false;
  }
}

function getProxyAgent(proxyUrl) {
  if (!proxyUrl) return undefined;
  const key = String(proxyUrl).trim();
  if (!key) return undefined;
  let agent = proxyAgentCache.get(key);
  if (agent) return agent;

  if (proxyAgentCache.size >= MAX_PROXY_AGENTS) {
    const oldestKey = proxyAgentCache.keys().next().value;
    if (oldestKey) proxyAgentCache.delete(oldestKey);
  }
  agent = new HttpsProxyAgent(key);
  proxyAgentCache.set(key, agent);
  return agent;
}

function clearProxyAgentCache() {
  proxyAgentCache.clear();
}

function getProxyAgentCacheSize() {
  return proxyAgentCache.size;
}

function decompressBuffer(buf, contentEncoding) {
  const enc = String(contentEncoding || "").toLowerCase().trim();
  if (!enc || enc === "identity" || buf.length === 0) return buf;
  try {
    if (enc.includes("gzip")) return zlib.gunzipSync(buf);
    if (enc.includes("br")) return zlib.brotliDecompressSync(buf);
    if (enc.includes("deflate")) return zlib.inflateSync(buf);
  } catch (_) {}
  return buf;
}

function request(urlStr, opts = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    let urlObj;
    try {
      urlObj = new URL(urlStr);
    } catch (err) {
      return reject(new Error("Invalid URL: " + urlStr));
    }

    const isHttp = urlObj.protocol === "http:";
    const mod = isHttp ? http : https;
    const method = (opts.method || "GET").toUpperCase();
    const headers = Object.assign({ "User-Agent": DEFAULT_UA }, opts.headers || {});
    let bodyBuf = null;
    if (opts.body !== undefined && opts.body !== null) {
      bodyBuf = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body), "utf8");
      if (!headers["Content-Length"] && !headers["content-length"]) {
        headers["Content-Length"] = bodyBuf.length;
      }
    }

    const reqOpts = {
      hostname: urlObj.hostname,
      port: urlObj.port || (isHttp ? 80 : 443),
      path: urlObj.pathname + urlObj.search,
      method,
      headers,
      timeout: opts.timeout || 15000,
      lookup: cachedLookup,
    };

    const useProxy = shouldUseProxy(urlStr, opts.settings, opts.proxy);
    if (useProxy && opts.settings && opts.settings.proxy) {
      reqOpts.agent = getProxyAgent(opts.settings.proxy);
    } else {
      reqOpts.agent = isHttp ? keepAliveHttpAgent : keepAliveHttpsAgent;
    }

    const req = mod.request(reqOpts, (res) => {
      const sc = res.headers["set-cookie"] || [];
      if (
        opts.followRedirects !== false &&
        [301, 302, 303, 307, 308].includes(res.statusCode) &&
        res.headers.location &&
        redirects < (opts.maxRedirects || 5)
      ) {
        res.resume();
        const nextUrl = new URL(res.headers.location, urlStr).href;
        const nextOpts = Object.assign({}, opts);
        if (res.statusCode === 303) {
          nextOpts.method = "GET";
          delete nextOpts.body;
        }
        return request(nextUrl, nextOpts, redirects + 1)
          .then((r) => {
            r.cookies = sc.concat(r.cookies || []);
            resolve(r);
          })
          .catch(reject);
      }

      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const rawBuf = Buffer.concat(chunks);
        const buf = decompressBuffer(rawBuf, res.headers["content-encoding"]);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          cookies: sc,
          body: buf.toString("utf8"),
          buffer: buf,
          finalUrl: urlStr,
        });
      });
    });

    if (typeof req.setNoDelay === "function") req.setNoDelay(true);
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("Request timeout: " + urlObj.hostname));
    });

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function streamProxy(targetUrl, clientReq, clientRes, opts = {}, redirects = 0) {
  const corsHeaders = opts.corsHeaders || {};
  let urlObj;
  try {
    urlObj = new URL(targetUrl);
  } catch (_) {
    clientRes.writeHead(400, Object.assign({ "Content-Type": "application/json" }, corsHeaders));
    clientRes.end(JSON.stringify({ error: "Invalid proxy URL" }));
    return;
  }

  const isHttp = urlObj.protocol === "http:";
  const mod = isHttp ? http : https;
  const headers = {
    "User-Agent": opts.ua || DEFAULT_UA,
  };
  if (opts.referer) headers["Referer"] = opts.referer;
  if (opts.origin) headers["Origin"] = opts.origin;
  if (opts.cookie) headers["Cookie"] = opts.cookie;
  if (clientReq.headers["range"]) headers["Range"] = clientReq.headers["range"];

  const reqOpts = {
    hostname: urlObj.hostname,
    port: urlObj.port || (isHttp ? 80 : 443),
    path: urlObj.pathname + urlObj.search,
    method: clientReq.method === "HEAD" ? "HEAD" : "GET",
    headers,
    timeout: opts.timeout || 20000,
    lookup: cachedLookup,
  };

  const useProxy = shouldUseProxy(targetUrl, opts.settings, opts.proxy);
  if (useProxy && opts.settings && opts.settings.proxy) {
    reqOpts.agent = getProxyAgent(opts.settings.proxy);
  } else if (!/\.flv(\?|$)/i.test(targetUrl)) {
    reqOpts.agent = isHttp ? keepAliveHttpAgent : keepAliveHttpsAgent;
  } else {
    reqOpts.agent = isHttp ? streamHttpAgent : streamHttpsAgent;
  }

  if (clientRes.socket && typeof clientRes.socket.setNoDelay === "function") {
    try {
      clientRes.socket.setNoDelay(true);
    } catch (_) {}
  }

  const cleanupUpstream = () => {
    if (!upstreamReq.destroyed) upstreamReq.destroy();
  };

  const upstreamReq = mod.request(reqOpts, (upstreamRes) => {
    if (typeof upstreamReq.setTimeout === "function") {
      upstreamReq.setTimeout(0);
    }

    if (
      [301, 302, 303, 307, 308].includes(upstreamRes.statusCode) &&
      upstreamRes.headers.location &&
      redirects < 5
    ) {
      upstreamRes.resume();
      clientReq.removeListener("close", cleanupUpstream);
      clientRes.removeListener("close", cleanupUpstream);
      const nextUrl = new URL(upstreamRes.headers.location, targetUrl).href;
      return streamProxy(nextUrl, clientReq, clientRes, opts, redirects + 1);
    }

    if (upstreamRes.statusCode >= 400 && typeof opts.onAllFailed === "function" && !clientRes.headersSent) {
      upstreamRes.resume();
      clientReq.removeListener("close", cleanupUpstream);
      clientRes.removeListener("close", cleanupUpstream);
      const fallback = opts.onAllFailed;
      fallback([`${urlObj.hostname} HTTP ${upstreamRes.statusCode}`]);
      return;
    }

    const respHeaders = Object.assign(
      {
        "Content-Type": upstreamRes.headers["content-type"] || "application/octet-stream",
      },
      corsHeaders
    );
    if (upstreamRes.headers["content-length"]) {
      respHeaders["Content-Length"] = upstreamRes.headers["content-length"];
    }
    if (upstreamRes.headers["content-range"]) {
      respHeaders["Content-Range"] = upstreamRes.headers["content-range"];
    }
    if (upstreamRes.headers["accept-ranges"]) {
      respHeaders["Accept-Ranges"] = upstreamRes.headers["accept-ranges"];
    }

    if (clientReq.method === "HEAD" && !respHeaders["Content-Length"]) {
      respHeaders["Content-Length"] = "0";
    }
    clientRes.writeHead(upstreamRes.statusCode || 200, respHeaders);
    if (clientReq.method === "HEAD") {
      upstreamRes.resume();
      clientRes.end();
      return;
    }
    upstreamRes.pipe(clientRes);
    upstreamRes.on("error", () => {
      if (!clientRes.writableEnded) clientRes.end();
    });
  });

  if (typeof upstreamReq.setNoDelay === "function") upstreamReq.setNoDelay(true);
  upstreamReq.on("error", (err) => {
    if (!clientRes.headersSent) {
      if (typeof opts.onAllFailed === "function") {
        clientReq.removeListener("close", cleanupUpstream);
        clientRes.removeListener("close", cleanupUpstream);
        opts.onAllFailed([err.message]);
        return;
      }
      clientRes.writeHead(502, Object.assign({ "Content-Type": "application/json" }, corsHeaders));
      clientRes.end(JSON.stringify({ error: err.message }));
    } else if (!clientRes.writableEnded) {
      clientRes.end();
    }
  });

  upstreamReq.on("timeout", () => {
    upstreamReq.destroy(new Error("Upstream connect timeout"));
  });

  clientReq.on("close", cleanupUpstream);
  clientRes.on("close", cleanupUpstream);

  upstreamReq.end();
}

function streamProxyRace(candidateUrls, clientReq, clientRes, opts = {}) {
  const corsHeaders = opts.corsHeaders || {};
  const urls = (candidateUrls || []).filter((u) => typeof u === "string" && /^https?:\/\//i.test(u));
  if (urls.length === 0) {
    clientRes.writeHead(400, Object.assign({ "Content-Type": "application/json" }, corsHeaders));
    clientRes.end(JSON.stringify({ error: "No candidate URLs" }));
    return;
  }
  if (urls.length === 1 || clientReq.method === "HEAD") {
    return streamProxy(urls[0], clientReq, clientRes, opts);
  }

  if (clientRes.socket && typeof clientRes.socket.setNoDelay === "function") {
    try {
      clientRes.socket.setNoDelay(true);
    } catch (_) {}
  }

  // 8KB proves real media payload (past FLV/HTTP headers) while minimizing time-to-first-frame
  const WIN_BYTES = opts.winBytes || 8 * 1024;
  const tStart = Date.now();
  let settled = false;
  let clientClosed = false;
  let remaining = urls.length;
  const activeReqs = new Set();
  const activeResps = new Set();
  const errors = [];

  function destroyAll(exceptReq, exceptRes) {
    for (const r of activeReqs) {
      if (r !== exceptReq && !r.destroyed) {
        try {
          r.destroy();
        } catch (_) {}
      }
    }
    for (const rs of activeResps) {
      if (rs !== exceptRes && !rs.destroyed) {
        try {
          rs.destroy();
        } catch (_) {}
      }
    }
  }

  const onClientClose = () => {
    clientClosed = true;
    if (!settled) {
      settled = true;
      destroyAll(null, null);
    }
  };
  clientReq.on("close", onClientClose);
  clientRes.on("close", onClientClose);

  function noteCandidateFailure(host, reason) {
    errors.push(`${host} ${reason}`);
    if (typeof opts.onCandidateFail === "function") {
      try {
        opts.onCandidateFail(host, reason);
      } catch (_) {}
    }
    remaining--;
    checkAllFailed();
  }

  function launchCandidate(targetUrl, redirects = 0) {
    if (settled || clientClosed) return;
    let urlObj;
    try {
      urlObj = new URL(targetUrl);
    } catch (e) {
      remaining--;
      errors.push(e.message);
      checkAllFailed();
      return;
    }

    const isHttp = urlObj.protocol === "http:";
    const mod = isHttp ? http : https;
    const headers = { "User-Agent": opts.ua || DEFAULT_UA };
    if (opts.referer) headers["Referer"] = opts.referer;
    if (opts.origin) headers["Origin"] = opts.origin;
    if (opts.cookie) headers["Cookie"] = opts.cookie;
    if (clientReq.headers["range"]) headers["Range"] = clientReq.headers["range"];

    const reqOpts = {
      hostname: urlObj.hostname,
      port: urlObj.port || (isHttp ? 80 : 443),
      path: urlObj.pathname + urlObj.search,
      method: "GET",
      headers,
      timeout: opts.timeout || 10000,
      lookup: cachedLookup,
    };
    const useProxy = shouldUseProxy(targetUrl, opts.settings, opts.proxy);
    if (useProxy && opts.settings && opts.settings.proxy) {
      reqOpts.agent = getProxyAgent(opts.settings.proxy);
    } else if (!/\.flv(\?|$)/i.test(targetUrl)) {
      reqOpts.agent = isHttp ? keepAliveHttpAgent : keepAliveHttpsAgent;
    } else {
      reqOpts.agent = isHttp ? streamHttpAgent : streamHttpsAgent;
    }

    const uReq = mod.request(reqOpts, (uRes) => {
      if (settled || clientClosed) {
        uRes.destroy();
        return;
      }
      if (typeof uReq.setTimeout === "function") {
        uReq.setTimeout(0);
      }
      if ([301, 302, 303, 307, 308].includes(uRes.statusCode) && uRes.headers.location && redirects < 5) {
        uRes.resume();
        activeReqs.delete(uReq);
        const nextUrl = new URL(uRes.headers.location, targetUrl).href;
        launchCandidate(nextUrl, redirects + 1);
        return;
      }
      if (uRes.statusCode >= 400) {
        uRes.resume();
        activeReqs.delete(uReq);
        noteCandidateFailure(urlObj.hostname, `HTTP ${uRes.statusCode}`);
        return;
      }

      activeResps.add(uRes);
      const chunks = [];
      let totalLen = 0;

      function declareWinner(alreadyEnded) {
        if (settled || clientClosed) return;
        settled = true;
        uRes.removeListener("data", onData);
        uRes.removeListener("end", onEnd);
        uRes.removeListener("error", onErr);
        clientReq.removeListener("close", onClientClose);
        clientRes.removeListener("close", onClientClose);
        destroyAll(uReq, uRes);

        const elapsed = Date.now() - tStart;
        if (typeof opts.onWinner === "function") {
          try {
            opts.onWinner(urlObj.hostname, elapsed);
          } catch (_) {}
        }

        const respHeaders = Object.assign(
          {
            "Content-Type": uRes.headers["content-type"] || "video/x-flv",
          },
          corsHeaders
        );
        if (uRes.headers["content-length"]) respHeaders["Content-Length"] = uRes.headers["content-length"];
        if (uRes.headers["content-range"]) respHeaders["Content-Range"] = uRes.headers["content-range"];
        if (uRes.headers["accept-ranges"]) respHeaders["Accept-Ranges"] = uRes.headers["accept-ranges"];

        clientRes.writeHead(uRes.statusCode || 200, respHeaders);
        for (const c of chunks) {
          clientRes.write(c);
        }
        if (alreadyEnded) {
          if (!clientRes.writableEnded) clientRes.end();
          return;
        }
        uRes.pipe(clientRes);
        const stopWinner = () => {
          if (!uReq.destroyed) uReq.destroy();
          if (!uRes.destroyed) uRes.destroy();
        };
        clientReq.once("close", stopWinner);
        clientRes.once("close", stopWinner);
        uRes.on("error", () => {
          if (!clientRes.writableEnded) clientRes.end();
        });
      }

      function onData(chunk) {
        if (settled || clientClosed) {
          uRes.destroy();
          return;
        }
        chunks.push(chunk);
        totalLen += chunk.length;
        if (totalLen >= WIN_BYTES) {
          declareWinner(false);
        }
      }

      function onEnd() {
        if (settled || clientClosed) return;
        if (totalLen > 0) {
          declareWinner(true);
        } else {
          activeResps.delete(uRes);
          noteCandidateFailure(urlObj.hostname, "empty body");
        }
      }

      function onErr(err) {
        if (settled) return;
        activeResps.delete(uRes);
        noteCandidateFailure(urlObj.hostname, err.message);
      }

      uRes.on("data", onData);
      uRes.on("end", onEnd);
      uRes.on("error", onErr);
    });

    if (typeof uReq.setNoDelay === "function") uReq.setNoDelay(true);
    activeReqs.add(uReq);
    uReq.on("error", (err) => {
      if (settled) return;
      activeReqs.delete(uReq);
      noteCandidateFailure(urlObj.hostname, err.message);
    });
    uReq.on("timeout", () => {
      uReq.destroy(new Error("timeout"));
    });
    uReq.end();
  }

  function checkAllFailed() {
    if (settled || clientClosed) return;
    if (remaining <= 0) {
      settled = true;
      clientReq.removeListener("close", onClientClose);
      clientRes.removeListener("close", onClientClose);
      if (typeof opts.onAllFailed === "function" && !clientRes.headersSent) {
        opts.onAllFailed(errors);
        return;
      }
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, Object.assign({ "Content-Type": "application/json" }, corsHeaders));
        clientRes.end(JSON.stringify({ error: errors.join(" ; ") || "All CDNs failed" }));
      }
    }
  }

  for (const u of urls) {
    launchCandidate(u, 0);
  }
}

function rewriteM3u8(body, baseUrl, port, ref, proxyFlag, sid) {
  const qsExtra = sid
    ? "&sid=" + encodeURIComponent(sid)
    : (ref ? "&ref=" + encodeURIComponent(ref) : "") +
      (proxyFlag !== undefined ? "&proxy=" + (proxyFlag ? "1" : "0") : "");

  function wrapUrl(rawUrl, forcePlaylist) {
    let abs;
    try {
      abs = new URL(rawUrl, baseUrl).href;
    } catch (_) {
      return rawUrl;
    }
    const isPlaylist = Boolean(forcePlaylist) || /\.m3u8(\?|$)/i.test(abs);
    const endpoint = isPlaylist ? "/api/m3u8/sub.m3u8" : "/api/proxy";
    return `http://127.0.0.1:${port}${endpoint}?url=${encodeURIComponent(abs)}${qsExtra}`;
  }

  let nextIsPlaylist = false;
  return body
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        if (/^#EXT-X-STREAM-INF:/i.test(trimmed)) {
          nextIsPlaylist = true;
          return line;
        }
        const tagIsPlaylist = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF):/i.test(trimmed);
        return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${wrapUrl(uri, tagIsPlaylist)}"`);
      }
      const out = wrapUrl(trimmed, nextIsPlaylist);
      nextIsPlaylist = false;
      return out;
    })
    .join("\r\n");
}

module.exports = {
  DEFAULT_UA,
  shouldUseProxy,
  getProxyAgent,
  clearProxyAgentCache,
  getProxyAgentCacheSize,
  recordCdnWin,
  recordCdnFail,
  rankCdnUrls,
  clearCdnStats,
  request,
  streamProxy,
  streamProxyRace,
  rewriteM3u8,
};
