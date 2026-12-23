"use strict";

const crypto = require("crypto");

const DEFAULT_MEDIA_SESSION_TTL = 12 * 3600 * 1000;
const DEFAULT_MAX_SESSIONS = 300;

function createMediaSessionStore(options = {}) {
  const getPort = typeof options.getPort === "function" ? options.getPort : () => options.port || 3001;
  const ttlMs = options.ttlMs || DEFAULT_MEDIA_SESSION_TTL;
  const maxSessions = options.maxSessions || DEFAULT_MAX_SESSIONS;
  const mediaSessions = new Map();

  function createMediaSession(opts = {}) {
    const now = Date.now();
    if (mediaSessions.size > maxSessions) {
      const keepTarget = Math.floor(maxSessions * 0.8);
      for (const [k, v] of mediaSessions.entries()) {
        if (now - v.createdAt > ttlMs || mediaSessions.size > keepTarget) {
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
      refreshUrls: typeof opts.refreshUrls === "function" ? opts.refreshUrls : null,
      createdAt: now,
    };
    mediaSessions.set(sid, entry);
    return { sid, entry };
  }

  function getMediaSession(sid) {
    if (!sid) return null;
    const entry = mediaSessions.get(sid);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > ttlMs) {
      mediaSessions.delete(sid);
      return null;
    }
    return entry;
  }

  function parseM3u8Variants(body, baseUrl, sid) {
    const port = getPort();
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
        url: `http://127.0.0.1:${port}/api/m3u8/stream.m3u8?url=${encodeURIComponent(abs)}&sid=${encodeURIComponent(sid)}`,
      });
    }
    variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
    return variants;
  }

  return {
    createMediaSession,
    getMediaSession,
    parseM3u8Variants,
    size: () => mediaSessions.size,
  };
}

module.exports = {
  createMediaSessionStore,
};
