"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const bg = require("../browser-extension/background");

function createDelayedMockStorage() {
  const store = new Map();
  return {
    async get(key) {
      await new Promise((r) => setTimeout(r, 15));
      if (Array.isArray(key)) {
        const out = {};
        for (const k of key) if (store.has(k)) out[k] = structuredClone(store.get(k));
        return out;
      }
      return store.has(key) ? { [key]: structuredClone(store.get(key)) } : {};
    },
    async set(obj) {
      await new Promise((r) => setTimeout(r, 15));
      for (const [k, v] of Object.entries(obj)) {
        store.set(k, structuredClone(v));
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
    },
  };
}

test("recordStream serializes concurrent writes per tab without losing streams or sizes", async () => {
  const storage = createDelayedMockStorage();
  const badges = [];
  const mgr = bg.createTabStreamManager(storage, (tabId, count) => badges.push({ tabId, count }));

  await Promise.all([
    mgr.recordStream(10, "https://cdn.example.com/master.m3u8", "m3u8", { referer: "https://site.test/" }, 0),
    mgr.recordStream(10, "https://cdn.example.com/master.m3u8", "m3u8", {}, 2048),
    mgr.recordStream(10, "https://cdn.example.com/video_1080p.mp4", "mp4", { referer: "https://site.test/" }, 50_000_000),
    mgr.recordStream(10, "https://cdn.example.com/preview_ad.mp4", "mp4", {}, 500_000),
  ]);

  const streams = await mgr.getTabStreams(10);
  assert.equal(streams.length, 3);
  assert.equal(streams[0].url, "https://cdn.example.com/master.m3u8");
  assert.equal(streams[0].size, 2048);
  assert.equal(streams[0].referer, "https://site.test/");
  assert.equal(streams[1].url, "https://cdn.example.com/video_1080p.mp4");
  assert.equal(streams[2].url, "https://cdn.example.com/preview_ad.mp4");
  assert.equal(badges[badges.length - 1].count, 3);
});

test("handleTabUrlUpdate clears streams after simulated MV3 Service Worker restart", async () => {
  const storage = createDelayedMockStorage();
  const mgr1 = bg.createTabStreamManager(storage);

  await mgr1.handleTabUrlUpdate(42, "https://video.example.com/watch/1");
  await mgr1.recordStream(42, "https://cdn.example.com/v1.m3u8", "m3u8", {}, 1000);
  assert.equal((await mgr1.getTabStreams(42)).length, 1);

  // Simulate Service Worker restart: fresh manager instance sharing the same storage.session
  const mgr2 = bg.createTabStreamManager(storage);
  // Same URL with hash change should NOT clear
  await mgr2.handleTabUrlUpdate(42, "https://video.example.com/watch/1#t=10");
  assert.equal((await mgr2.getTabStreams(42)).length, 1);

  // Navigating to a different page MUST clear old streams
  await mgr2.handleTabUrlUpdate(42, "https://video.example.com/watch/2");
  assert.equal((await mgr2.getTabStreams(42)).length, 0);
});
