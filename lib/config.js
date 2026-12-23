"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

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

const POTPLAYER_EXE_CANDIDATES = [
  path.join(process.env.ProgramFiles || "", "DAUM", "PotPlayer", "PotPlayerMini64.exe"),
  path.join(process.env.ProgramFiles || "", "DAUM", "PotPlayer", "PotPlayer64.exe"),
  path.join(process.env["ProgramFiles(x86)"] || "", "DAUM", "PotPlayer", "PotPlayerMini.exe"),
  "D:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini64.exe",
  "D:\\DAUM\\PotPlayer\\PotPlayerMini64.exe",
  "D:\\PotPlayer\\PotPlayerMini64.exe",
];

function detectPotPlayerExe() {
  for (const p of POTPLAYER_EXE_CANDIDATES) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch (_) {}
  }
  return "";
}

function isSafePotPlayerPath(exePath) {
  const clean = String(exePath || "").trim();
  if (!clean) return { ok: true, value: "" };
  if (/[\r\n\0]/.test(clean)) {
    return { ok: false, error: "PotPlayer 路径包含非法字符" };
  }
  const base = path.win32.basename(clean).toLowerCase();
  if (!base.endsWith(".exe") || !base.includes("potplayer")) {
    return {
      ok: false,
      error: "PotPlayer 路径必须指向 PotPlayer 可执行文件（文件名需包含 PotPlayer 且以 .exe 结尾）",
    };
  }
  return { ok: true, value: clean };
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

function createConfigStore(options = {}) {
  const dir = options.dir || path.join(__dirname, "..");
  const configFile = options.configFile || path.join(dir, "config.json");
  const legacyCandidates = options.legacyCandidates || [
    path.join(dir, "PotPlayer", "PlayParse", "LiveStream_Config.json"),
    path.join(process.env.ProgramFiles || "", "DAUM", "PotPlayer", "Extension", "Media", "PlayParse", "LiveStream_Config.json"),
    path.join(process.env["ProgramFiles(x86)"] || "", "DAUM", "PotPlayer", "Extension", "Media", "PlayParse", "LiveStream_Config.json"),
  ];

  let configCache = { mtimeMs: 0, data: null };

  function initConfig() {
    if (fs.existsSync(configFile)) return;
    let migrated = defaultConfig();
    for (const cand of legacyCandidates) {
      try {
        if (cand && fs.existsSync(cand)) {
          const legacy = JSON.parse(fs.readFileSync(cand, "utf8"));
          migrated = normalizeConfig(legacy);
          break;
        }
      } catch (_) {}
    }
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(migrated, null, 2), "utf8");
  }

  function readConfig() {
    try {
      const st = fs.statSync(configFile);
      if (configCache.data && configCache.mtimeMs === st.mtimeMs) {
        return configCache.data;
      }
      const parsed = normalizeConfig(JSON.parse(fs.readFileSync(configFile, "utf8")));
      configCache = { mtimeMs: st.mtimeMs, data: parsed };
      return parsed;
    } catch (_) {
      return configCache.data || defaultConfig();
    }
  }

  function writeConfig(cfg) {
    const normalized = normalizeConfig(cfg);
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(normalized, null, 2), "utf8");
    try {
      configCache = { mtimeMs: fs.statSync(configFile).mtimeMs, data: normalized };
    } catch (_) {
      configCache = { mtimeMs: 0, data: normalized };
    }
    return normalized;
  }

  function getPlatformCookie(platform) {
    const cfg = readConfig();
    return (cfg.platforms && cfg.platforms[platform] && cfg.platforms[platform].cookie) || "";
  }

  return {
    configFile,
    initConfig,
    readConfig,
    writeConfig,
    getPlatformCookie,
  };
}

module.exports = {
  ALL_PLATFORMS,
  detectPotPlayerExe,
  isSafePotPlayerPath,
  defaultConfig,
  normalizeConfig,
  createConfigStore,
};
