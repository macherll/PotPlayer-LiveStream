"use strict";

const http = require("http");
const https = require("https");
const HttpsProxyAgent = require("https-proxy-agent");

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const keepAliveHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 48,
  maxFreeSockets: 16,
});

const keepAliveHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 48,
  maxFreeSockets: 16,
});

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

function createAgent(proxyUrl) {
  if (!proxyUrl) return undefined;
  return new HttpsProxyAgent(proxyUrl);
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
    };

    const useProxy = shouldUseProxy(urlStr, opts.settings, opts.proxy);
    if (useProxy && opts.settings && opts.settings.proxy) {
      reqOpts.agent = createAgent(opts.settings.proxy);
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
        const buf = Buffer.concat(chunks);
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

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Request timeout: " + urlObj.hostname));
    });

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function streamProxy(targetUrl, clientReq, clientRes, opts = {}, redirects = 0) {
  let urlObj;
  try {
    urlObj = new URL(targetUrl);
  } catch (_) {
    clientRes.writeHead(400, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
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
    timeout: 20000,
  };

  const useProxy = shouldUseProxy(targetUrl, opts.settings, opts.proxy);
  if (useProxy && opts.settings && opts.settings.proxy) {
    reqOpts.agent = createAgent(opts.settings.proxy);
  } else if (!/\.flv(\?|$)/i.test(targetUrl)) {
    reqOpts.agent = isHttp ? keepAliveHttpAgent : keepAliveHttpsAgent;
  } else {
    reqOpts.agent = false;
  }

  if (clientRes.socket && typeof clientRes.socket.setNoDelay === "function") {
    try {
      clientRes.socket.setNoDelay(true);
    } catch (_) {}
  }

  const upstreamReq = mod.request(reqOpts, (upstreamRes) => {
    if (
      [301, 302, 303, 307, 308].includes(upstreamRes.statusCode) &&
      upstreamRes.headers.location &&
      redirects < 5
    ) {
      upstreamRes.resume();
      const nextUrl = new URL(upstreamRes.headers.location, targetUrl).href;
      return streamProxy(nextUrl, clientReq, clientRes, opts, redirects + 1);
    }

    const respHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Content-Type": upstreamRes.headers["content-type"] || "application/octet-stream",
    };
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

  upstreamReq.on("error", (err) => {
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      clientRes.end(JSON.stringify({ error: err.message }));
    } else if (!clientRes.writableEnded) {
      clientRes.end();
    }
  });

  upstreamReq.on("timeout", () => {
    upstreamReq.destroy();
  });

  const cleanupUpstream = () => {
    if (!upstreamReq.destroyed) upstreamReq.destroy();
  };
  clientReq.on("close", cleanupUpstream);
  clientRes.on("close", cleanupUpstream);

  upstreamReq.end();
}

function streamProxyRace(candidateUrls, clientReq, clientRes, opts = {}) {
  const urls = (candidateUrls || []).filter((u) => typeof u === "string" && /^https?:\/\//i.test(u));
  if (urls.length === 0) {
    clientRes.writeHead(400, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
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

  const WIN_BYTES = 32 * 1024;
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
        try { r.destroy(); } catch (_) {}
      }
    }
    for (const rs of activeResps) {
      if (rs !== exceptRes && !rs.destroyed) {
        try { rs.destroy(); } catch (_) {}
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
      timeout: 12000,
    };
    const useProxy = shouldUseProxy(targetUrl, opts.settings, opts.proxy);
    if (useProxy && opts.settings && opts.settings.proxy) {
      reqOpts.agent = createAgent(opts.settings.proxy);
    } else if (!/\.flv(\?|$)/i.test(targetUrl)) {
      reqOpts.agent = isHttp ? keepAliveHttpAgent : keepAliveHttpsAgent;
    } else {
      reqOpts.agent = false;
    }

    const uReq = mod.request(reqOpts, (uRes) => {
      if (settled || clientClosed) {
        uRes.destroy();
        return;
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
        errors.push(`${urlObj.hostname} HTTP ${uRes.statusCode}`);
        remaining--;
        checkAllFailed();
        return;
      }

      activeResps.add(uRes);
      const chunks = [];
      let totalLen = 0;

      function declareWinner() {
        if (settled || clientClosed) return;
        settled = true;
        uRes.removeListener("data", onData);
        uRes.removeListener("end", onEnd);
        uRes.removeListener("error", onErr);
        destroyAll(uReq, uRes);

        if (typeof opts.onWinner === "function") {
          try { opts.onWinner(urlObj.hostname, Date.now() - tStart); } catch (_) {}
        }

        const respHeaders = {
          "Access-Control-Allow-Origin": "*",
          "Content-Type": uRes.headers["content-type"] || "video/x-flv",
        };
        if (uRes.headers["content-length"]) respHeaders["Content-Length"] = uRes.headers["content-length"];
        if (uRes.headers["content-range"]) respHeaders["Content-Range"] = uRes.headers["content-range"];
        if (uRes.headers["accept-ranges"]) respHeaders["Accept-Ranges"] = uRes.headers["accept-ranges"];

        clientRes.writeHead(uRes.statusCode || 200, respHeaders);
        for (const c of chunks) {
          clientRes.write(c);
        }
        uRes.pipe(clientRes);
        const stopWinner = () => {
          if (!uReq.destroyed) uReq.destroy();
          if (!uRes.destroyed) uRes.destroy();
        };
        clientReq.on("close", stopWinner);
        clientRes.on("close", stopWinner);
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
          declareWinner();
        }
      }

      function onEnd() {
        if (settled || clientClosed) return;
        if (totalLen > 0) {
          declareWinner();
          if (!clientRes.writableEnded) clientRes.end();
        } else {
          activeResps.delete(uRes);
          errors.push(`${urlObj.hostname} empty body`);
          remaining--;
          checkAllFailed();
        }
      }

      function onErr(err) {
        if (settled) return;
        activeResps.delete(uRes);
        errors.push(`${urlObj.hostname} ${err.message}`);
        remaining--;
        checkAllFailed();
      }

      uRes.on("data", onData);
      uRes.on("end", onEnd);
      uRes.on("error", onErr);
    });

    activeReqs.add(uReq);
    uReq.on("error", (err) => {
      if (settled) return;
      activeReqs.delete(uReq);
      errors.push(`${urlObj.hostname} ${err.message}`);
      remaining--;
      checkAllFailed();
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
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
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
        // Rewrite URI="..." inside #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, etc.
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
  request,
  streamProxy,
  streamProxyRace,
  rewriteM3u8,
};
