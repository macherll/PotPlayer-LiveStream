"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const { createAppServer, CURRENT_VERSION } = require("../server");
const { createMediaSessionStore } = require("../lib/mediaSession");

function rawRequest(port, { method = "GET", path: reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test("server security, validation, and CRUD endpoints", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pot-ls-test-"));
  const configFile = path.join(tmpDir, "config.json");
  const logFile = path.join(tmpDir, "server.log");
  const spawnedCalls = [];

  const app = createAppServer({
    port: 0,
    configFile,
    logFile,
    silentLog: true,
    existsSyncFn: (p) => String(p).toLowerCase().includes("potplayer"),
    spawnFn: (exe, args) => {
      spawnedCalls.push({ exe, args });
      return { unref() {} };
    },
  });

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const port = app.server.address().port;

  t.after(async () => {
    await new Promise((r) => app.server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test("GET /api/status succeeds for local client", async () => {
    const r = await rawRequest(port, { path: "/api/status" });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.version, CURRENT_VERSION);
    assert.equal(r.headers["access-control-allow-origin"], undefined);
  });

  await t.test("blocks external web Origin and cross-site fetch on sensitive endpoints", async () => {
    const r1 = await rawRequest(port, {
      path: "/api/config",
      headers: { Origin: "https://evil.example.com" },
    });
    assert.equal(r1.status, 403);
    assert.equal(r1.headers["access-control-allow-origin"], undefined);

    const r2 = await rawRequest(port, {
      path: "/api/config",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(r2.status, 403);
  });

  await t.test("blocks DNS rebinding via non-local Host header", async () => {
    const r = await rawRequest(port, {
      path: "/api/status",
      headers: { Host: `evil.example.com:${port}` },
    });
    assert.equal(r.status, 403);
  });

  await t.test("allows Chrome extension Origin and echoes specific CORS header", async () => {
    const extOrigin = "chrome-extension://abcdefghijklmnop";
    const r = await rawRequest(port, {
      path: "/api/status",
      headers: { Origin: extOrigin, "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers["access-control-allow-origin"], extOrigin);
  });

  await t.test("POST /api/settings validates potplayerPath and rejects invalid JSON with 400", async () => {
    const badJson = await rawRequest(port, {
      method: "POST",
      path: "/api/settings",
      headers: { "Content-Type": "application/json" },
      body: "{bad-json",
    });
    assert.equal(badJson.status, 400);

    const badExe = await rawRequest(port, {
      method: "POST",
      path: "/api/settings",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ potplayerPath: "C:\\Windows\\System32\\cmd.exe" }),
    });
    assert.equal(badExe.status, 400);

    const okExe = await rawRequest(port, {
      method: "POST",
      path: "/api/settings",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ potplayerPath: "C:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini64.exe" }),
    });
    assert.equal(okExe.status, 200);
    assert.equal(okExe.json.ok, true);
  });

  await t.test("POST /api/open-potplayer blocks non-http schemes and launches valid http URLs", async () => {
    const badScheme = await rawRequest(port, {
      method: "POST",
      path: "/api/open-potplayer",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "file:///C:/Windows/win.ini" }),
    });
    assert.equal(badScheme.status, 400);

    const okLaunch = await rawRequest(port, {
      method: "POST",
      path: "/api/open-potplayer",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://live.bilibili.com/6" }),
    });
    assert.equal(okLaunch.status, 200);
    assert.equal(okLaunch.json.ok, true);
    assert.equal(spawnedCalls.length, 1);
    assert.equal(spawnedCalls[0].args[0], "https://live.bilibili.com/6");
  });

  await t.test("GET /api/proxy and /api/m3u8 block loopback SSRF targets by default", async () => {
    const r1 = await rawRequest(port, {
      path: `/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${port}/api/config`)}`,
    });
    assert.equal(r1.status, 400);

    const r2 = await rawRequest(port, {
      path: `/api/m3u8?url=${encodeURIComponent("http://169.254.169.254/latest/meta-data/")}`,
    });
    assert.equal(r2.status, 400);
  });

  await t.test("rejects oversized request body with 413", async () => {
    const huge = "a".repeat(2 * 1024 * 1024 + 64);
    const r = await rawRequest(port, {
      method: "POST",
      path: "/api/cookie/bilibili",
      headers: { "Content-Type": "text/plain" },
      body: huge,
    });
    assert.equal(r.status, 413);
  });

  await t.test("favorites CRUD round-trip", async () => {
    const add = await rawRequest(port, {
      method: "POST",
      path: "/api/favorites",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://www.huya.com/707", name: "测试主播" }),
    });
    assert.equal(add.status, 200);
    assert.equal(add.json.ok, true);
    const favId = add.json.favorite.id;

    const list = await rawRequest(port, { path: "/api/favorites" });
    assert.equal(list.status, 200);
    assert.equal(list.json.favorites.length, 1);
    assert.equal(list.json.favorites[0].name, "测试主播");

    const del = await rawRequest(port, { method: "DELETE", path: `/api/favorites/${favId}` });
    assert.equal(del.status, 200);
    assert.equal(del.json.removed, 1);
  });

  await t.test("HEAD /api/bilibili/play/live.flv short-circuits locally and validates roomId", async () => {
    const okHead = await rawRequest(port, {
      method: "HEAD",
      path: "/api/bilibili/play/live.flv?roomId=21452505&qn=400",
    });
    assert.equal(okHead.status, 200);
    assert.equal(okHead.headers["content-type"], "video/x-flv");

    const badRoom = await rawRequest(port, {
      method: "HEAD",
      path: "/api/bilibili/play/live.flv?roomId=abc",
    });
    assert.equal(badRoom.status, 400);
  });
});

test("parseM3u8Variants uses 127.0.0.1 and sorts variants highest resolution first", () => {
  const store = createMediaSessionStore({ port: 3001 });
  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720",
    "720p.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080",
    "1080p.m3u8",
  ].join("\n");
  const variants = store.parseM3u8Variants(master, "https://video.example.com/master.m3u8", "sid123");
  assert.equal(variants.length, 2);
  assert.equal(variants[0].label, "1080p");
  assert.equal(variants[1].label, "720p");
  assert.ok(variants[0].url.startsWith("http://127.0.0.1:3001/api/m3u8/stream.m3u8?"));
});
