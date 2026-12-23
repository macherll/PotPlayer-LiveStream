"use strict";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const EXTENSION_ORIGIN_RE = /^(chrome|moz|edge)-extension:\/\/[a-z0-9_-]+$/i;

function parseHostHeader(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return null;
  // IPv6 bracket form: [::1]:3001 or [::1]
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close < 0) return null;
    const host = raw.slice(0, close + 1);
    const rest = raw.slice(close + 1);
    const port = rest.startsWith(":") ? rest.slice(1) : "";
    return { host, port };
  }
  const idx = raw.lastIndexOf(":");
  if (idx >= 0) {
    return { host: raw.slice(0, idx), port: raw.slice(idx + 1) };
  }
  return { host: raw, port: "" };
}

function isAllowedHost(hostHeader, expectedPort) {
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;
  if (!LOCAL_HOSTS.has(parsed.host)) return false;
  if (expectedPort && parsed.port && String(expectedPort) !== parsed.port) {
    return false;
  }
  return true;
}

function isExtensionOrigin(origin) {
  return EXTENSION_ORIGIN_RE.test(String(origin || "").trim());
}

function isAllowedOrigin(origin, expectedPort) {
  const raw = String(origin || "").trim();
  if (!raw) return false;
  if (isExtensionOrigin(raw)) return true;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    if (!LOCAL_HOSTS.has(host)) return false;
    if (expectedPort && u.port && String(expectedPort) !== u.port) {
      return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

function getCorsHeaders(req, expectedPort) {
  const origin = req && req.headers && req.headers.origin;
  if (origin && isAllowedOrigin(origin, expectedPort)) {
    return {
      "Access-Control-Allow-Origin": origin,
      Vary: "Origin",
    };
  }
  return { Vary: "Origin" };
}

function checkApiAccess(req, expectedPort) {
  const headers = (req && req.headers) || {};
  const host = headers.host;
  if (host && !isAllowedHost(host, expectedPort)) {
    return { ok: false, status: 403, error: "Forbidden host" };
  }
  const origin = headers.origin;
  if (origin && !isAllowedOrigin(origin, expectedPort)) {
    return { ok: false, status: 403, error: "Forbidden origin" };
  }
  const fetchSite = String(headers["sec-fetch-site"] || "").toLowerCase();
  if (fetchSite === "cross-site" && !isExtensionOrigin(origin)) {
    return { ok: false, status: 403, error: "Cross-site request blocked" };
  }
  return { ok: true };
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h === "::1" || h === "0.0.0.0" || h === "169.254.169.254") {
    return true;
  }
  if (/^127\./.test(h)) return true;
  if (h.endsWith(".localhost")) return true;
  return false;
}

function isSafeHttpUrl(urlStr, opts = {}) {
  const raw = String(urlStr || "").trim();
  if (!raw || /[\r\n\0]/.test(raw)) {
    return { ok: false, error: "无效的 URL" };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    return { ok: false, error: "无效的 URL 格式" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "仅允许 http/https 协议地址" };
  }
  if (opts.blockLoopback && isLoopbackHost(parsed.hostname)) {
    return { ok: false, error: "禁止代理访问本机回环或元数据地址" };
  }
  return { ok: true, url: parsed.href, parsed };
}

module.exports = {
  isAllowedHost,
  isExtensionOrigin,
  isAllowedOrigin,
  getCorsHeaders,
  checkApiAccess,
  isLoopbackHost,
  isSafeHttpUrl,
};
