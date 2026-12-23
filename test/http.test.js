"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const zlib = require("node:zlib");

const httpLib = require("../lib/http");

test("shouldUseProxy matches proxyDomains and respects forceProxy", () => {
  const settings = {
    proxy: "http://127.0.0.1:10808",
    proxyEnabled: true,
    proxyDomains: ["twitch.tv", "ttvnw.net"],
  };
  assert.equal(httpLib.shouldUseProxy("https://gql.twitch.tv/gql", settings), true);
  assert.equal(httpLib.shouldUseProxy("https://usher.ttvnw.net/hls.m3u8", settings), true);
  assert.equal(httpLib.shouldUseProxy("https://live.bilibili.com/1", settings), false);
  assert.equal(httpLib.shouldUseProxy("https://live.bilibili.com/1", settings, true), true);
  assert.equal(httpLib.shouldUseProxy("https://gql.twitch.tv/gql", settings, false), false);
  assert.equal(
    httpLib.shouldUseProxy("https://gql.twitch.tv/gql", Object.assign({}, settings, { proxyEnabled: false }), true),
    false
  );
});

test("getProxyAgent caches HttpsProxyAgent instances by proxyUrl", () => {
  httpLib.clearProxyAgentCache();
  const a1 = httpLib.getProxyAgent("http://127.0.0.1:10808");
  const a2 = httpLib.getProxyAgent("http://127.0.0.1:10808");
  const a3 = httpLib.getProxyAgent("http://127.0.0.1:7890");
  assert.ok(a1);
  assert.strictEqual(a1, a2);
  assert.notStrictEqual(a1, a3);
  assert.equal(httpLib.getProxyAgentCacheSize(), 2);
});

test("rewriteM3u8 rewrites segment URLs, sub-playlists, and EXT-X-KEY URIs with 127.0.0.1", () => {
  const m3u8 = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
    "#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080",
    "1080p/index.m3u8",
    "#EXTINF:4.0,",
    "seg001.ts",
  ].join("\n");

  const out = httpLib.rewriteM3u8(m3u8, "https://cdn.example.com/live/master.m3u8", 3001, "https://example.com/", true, "abc123");
  assert.match(out, /URI="http:\/\/127\.0\.0\.1:3001\/api\/proxy\?url=https%3A%2F%2Fcdn\.example\.com%2Flive%2Fenc\.key&sid=abc123"/);
  assert.match(out, /http:\/\/127\.0\.0\.1:3001\/api\/m3u8\/sub\.m3u8\?url=https%3A%2F%2Fcdn\.example\.com%2Flive%2F1080p%2Findex\.m3u8&sid=abc123/);
  assert.match(out, /http:\/\/127\.0\.0\.1:3001\/api\/proxy\?url=https%3A%2F%2Fcdn\.example\.com%2Flive%2Fseg001\.ts&sid=abc123/);
});

test("request transparently decompresses gzip responses", async () => {
  const upstream = http.createServer((req, res) => {
    const gz = zlib.gzipSync(Buffer.from('{"ok":true,"msg":"hello"}', "utf8"));
    res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
    res.end(gz);
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  try {
    const port = upstream.address().port;
    const resp = await httpLib.request(`http://127.0.0.1:${port}/test`);
    assert.equal(resp.status, 200);
    assert.deepEqual(JSON.parse(resp.body), { ok: true, msg: "hello" });
  } finally {
    await new Promise((r) => upstream.close(r));
  }
});

test("streamProxyRace handles small-body winners cleanly and picks faster CDN", async () => {
  const slowServer = http.createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "video/x-flv" });
      res.end("SLOW_STREAM");
    }, 300);
  });
  const fastServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "video/x-flv" });
    res.end("FAST_SMALL_BODY");
  });
  await Promise.all([
    new Promise((r) => slowServer.listen(0, "127.0.0.1", r)),
    new Promise((r) => fastServer.listen(0, "127.0.0.1", r)),
  ]);

  let winnerHost = "";
  const proxyServer = http.createServer((req, res) => {
    httpLib.streamProxyRace(
      [
        `http://127.0.0.1:${slowServer.address().port}/a.flv`,
        `http://127.0.0.1:${fastServer.address().port}/b.flv`,
      ],
      req,
      res,
      {
        onWinner: (h) => {
          winnerHost = h;
        },
      }
    );
  });
  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));

  try {
    const resp = await httpLib.request(`http://127.0.0.1:${proxyServer.address().port}/race`);
    assert.equal(resp.status, 200);
    assert.equal(resp.body, "FAST_SMALL_BODY");
    assert.equal(winnerHost, "127.0.0.1");
  } finally {
    await Promise.all([
      new Promise((r) => proxyServer.close(r)),
      new Promise((r) => slowServer.close(r)),
      new Promise((r) => fastServer.close(r)),
    ]);
  }
});

test("rankCdnUrls prefers fast domestic nodes and demotes failed or overseas nodes", () => {
  httpLib.clearCdnStats();
  const urls = [
    "https://d1--ov-gotcha05.bilivideo.com/live.flv",
    "https://d1--cn-gotcha04.bilivideo.com/live.flv",
    "https://cn-gdgz-ct-01-01.bilivideo.com/live.flv",
  ];
  const initial = httpLib.rankCdnUrls(urls);
  assert.equal(new URL(initial[0]).hostname, "cn-gdgz-ct-01-01.bilivideo.com");
  assert.equal(new URL(initial[initial.length - 1]).hostname, "d1--ov-gotcha05.bilivideo.com");

  httpLib.recordCdnWin("d1--cn-gotcha04.bilivideo.com", 45);
  httpLib.recordCdnFail("cn-gdgz-ct-01-01.bilivideo.com");
  const updated = httpLib.rankCdnUrls(urls);
  assert.equal(new URL(updated[0]).hostname, "d1--cn-gotcha04.bilivideo.com");
  assert.equal(new URL(updated[updated.length - 1]).hostname, "cn-gdgz-ct-01-01.bilivideo.com");
});

test("streamProxyRace invokes onAllFailed hook for transparent CDN URL auto-refresh", async () => {
  const expiredServer = http.createServer((req, res) => {
    res.writeHead(403);
    res.end("expired");
  });
  const freshServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "video/x-flv" });
    res.end("FRESH_LIVE_DATA");
  });
  await Promise.all([
    new Promise((r) => expiredServer.listen(0, "127.0.0.1", r)),
    new Promise((r) => freshServer.listen(0, "127.0.0.1", r)),
  ]);

  const proxyServer = http.createServer((req, res) => {
    httpLib.streamProxyRace(
      [
        `http://127.0.0.1:${expiredServer.address().port}/a.flv`,
        `http://127.0.0.1:${expiredServer.address().port}/b.flv`,
      ],
      req,
      res,
      {
        onAllFailed: () => {
          httpLib.streamProxy(`http://127.0.0.1:${freshServer.address().port}/fresh.flv`, req, res);
        },
      }
    );
  });
  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));

  try {
    const resp = await httpLib.request(`http://127.0.0.1:${proxyServer.address().port}/watch`);
    assert.equal(resp.status, 200);
    assert.equal(resp.body, "FRESH_LIVE_DATA");
  } finally {
    await Promise.all([
      new Promise((r) => proxyServer.close(r)),
      new Promise((r) => expiredServer.close(r)),
      new Promise((r) => freshServer.close(r)),
    ]);
  }
});
