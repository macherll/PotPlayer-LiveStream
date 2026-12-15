"use strict";

const fs = require("fs");
const path = require("path");

const platforms = {};
const platformDir = __dirname;

function loadPlatform(file) {
  try {
    const full = path.join(platformDir, file);
    delete require.cache[require.resolve(full)];
    const mod = require(full);
    if (mod && mod.name && typeof mod.setup === "function") {
      platforms[mod.name] = mod;
      return mod;
    }
  } catch (e) {
    console.log("  [Platform] Failed to load " + file + ": " + e.message);
  }
  return null;
}

function loadAll(ctx) {
  const files = fs
    .readdirSync(platformDir)
    .filter((f) => f.endsWith(".js") && f !== "index.js");
  let loaded = 0;
  for (const f of files) {
    const mod = loadPlatform(f);
    if (mod) {
      mod._instance = mod.setup(ctx);
      loaded++;
    }
  }
  console.log(`  [Platform] Loaded ${loaded}/${files.length} platforms`);
}

function reloadPlatform(name, ctx) {
  const file = name + ".js";
  const mod = loadPlatform(file);
  if (mod) {
    mod._instance = mod.setup(ctx);
    return { ok: true, name: mod.name, version: mod.version || "1.0.0" };
  }
  return { error: "failed to reload " + name };
}

function matchUrl(url) {
  if (!url) return null;
  for (const key of Object.keys(platforms)) {
    const p = platforms[key];
    if (!p.patterns || !p._instance) continue;
    for (const pt of p.patterns) {
      const m = url.match(pt.re);
      if (m && m[1]) {
        return { platform: p.name, id: m[1], type: pt.type || "live" };
      }
    }
  }
  return null;
}

async function expandShortUrl(url, ctx) {
  if (!/(b23\.tv|v\.douyin\.com)/i.test(url)) return url;
  try {
    const r = await ctx.request(url, { followRedirects: true, maxRedirects: 5 });
    if (r && r.finalUrl) return r.finalUrl;
  } catch (_) {}
  return url;
}

async function detectAndPlay(url, ctx) {
  const expanded = await expandShortUrl(url.trim(), ctx);
  const matched = matchUrl(expanded);
  if (matched) {
    const p = platforms[matched.platform];
    if (matched.type === "video" && p._instance.getVideo) {
      return p._instance.getVideo(matched.id);
    }
    if (p._instance.getStream) {
      return p._instance.getStream(matched.id);
    }
  }
  return genericGetVideo(expanded, ctx);
}

async function genericGetVideo(url, ctx) {
  try {
    const r = await ctx.request(url);
    const body = r.body || "";
    const patterns = [
      { re: /https?:\/\/[^"'\s<>]+\.m3u8[^"'\s<>]*/i, type: "m3u8" },
      { re: /https?:\/\/[^"'\s<>]+\.flv[^"'\s<>]*/i, type: "flv" },
      { re: /https?:\/\/[^"'\s<>]+\.mp4[^"'\s<>]*/i, type: "mp4" },
    ];
    for (const p of patterns) {
      const m = body.match(p.re);
      if (m) return { url: m[0], type: p.type, platform: "generic" };
    }
    return { error: "未在该页面找到可播放的视频或直播流" };
  } catch (e) {
    return { error: "请求失败: " + e.message };
  }
}

function getPlatformsInfo() {
  return Object.keys(platforms).map((k) => {
    const p = platforms[k];
    return {
      name: p.name,
      label: p.label || p.name,
      version: p.version || "1.0.0",
      patterns: (p.patterns || []).map((pt) => pt.re.source),
    };
  });
}

module.exports = {
  loadAll,
  reloadPlatform,
  matchUrl,
  detectAndPlay,
  getPlatformsInfo,
  platforms,
};
