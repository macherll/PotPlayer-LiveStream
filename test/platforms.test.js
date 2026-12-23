"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const platformModules = require("../platforms");
const bilibiliMod = require("../platforms/bilibili");

test("platform URL pattern matching covers all 10 platforms including huajiao /l/", () => {
  const dummyCtx = {
    PORT: 3001,
    UA: "test",
    request: async () => ({ status: 200, body: "{}", cookies: [] }),
    httpsGet: async () => ({ status: 200, body: "{}", cookies: [] }),
    httpsPostJSON: async () => ({ status: 200, body: "{}", cookies: [] }),
    httpsPostForm: async () => ({ status: 200, body: "{}", cookies: [] }),
    readConfig: () => ({}),
    getCookie: () => "",
    getSettings: () => ({}),
    makeM3u8ProxyUrl: (u) => u,
    makeStreamProxyUrl: (u) => u,
  };
  platformModules.loadAll(dummyCtx);

  const cases = [
    ["https://live.bilibili.com/6", "bilibili", "6", "live"],
    ["https://www.bilibili.com/video/BV1xx411c7mD", "bilibili", "BV1xx411c7mD", "video"],
    ["https://www.douyu.com/6979222", "douyu", "6979222", "live"],
    ["https://www.douyu.com/topic/s14?rid=123456", "douyu", "123456", "live"],
    ["https://www.huya.com/707", "huya", "707", "live"],
    ["https://live.douyin.com/998877", "douyin", "998877", "live"],
    ["https://www.twitch.tv/shroud", "twitch", "shroud", "live"],
    ["https://live.acfun.cn/live/12345", "acfun", "12345", "live"],
    ["https://www.acfun.cn/v/ac98765", "acfun", "ac98765", "video"],
    ["https://live.kuaishou.com/u/test_anchor", "kuaishou", "test_anchor", "live"],
    ["https://www.yy.com/22490906", "yy", "22490906", "live"],
    ["https://cc.163.com/123456", "cc", "123456", "live"],
    ["https://www.huajiao.com/l/334455", "huajiao", "334455", "live"],
    ["https://www.huajiao.com/334455", "huajiao", "334455", "live"],
  ];

  for (const [url, expectedPlat, expectedId, expectedType] of cases) {
    const m = platformModules.matchUrl(url);
    assert.ok(m, `Expected match for ${url}`);
    assert.equal(m.platform, expectedPlat);
    assert.equal(m.id, expectedId);
    assert.equal(m.type, expectedType);
  }
});

test("bilibili getStream uses 1-RTT lazy qualities, deduplicates in-flight calls, and supports prewarming", async () => {
  let playInfoCalls = 0;
  const mockInst = bilibiliMod.setup({
    PORT: 3001,
    getCookie: () => "",
    makeStreamProxyUrl: (u) => `http://127.0.0.1:3001/api/proxy/live.flv?url=${encodeURIComponent(u)}`,
    makeM3u8ProxyUrl: (u) => `http://127.0.0.1:3001/api/m3u8?url=${encodeURIComponent(u)}`,
    httpsGet: async (url) => {
      if (url.includes("Room/get_info")) {
        return {
          body: JSON.stringify({
            code: 0,
            data: { room_id: 21452505, uid: 1001, live_status: 1, title: "测试直播", area_name: "游戏" },
          }),
        };
      }
      if (url.includes("Master/info")) {
        return { body: JSON.stringify({ code: 0, data: { info: { uname: "测试UP" } } }) };
      }
      if (url.includes("getRoomPlayInfo")) {
        playInfoCalls++;
        const qnMatch = url.match(/qn=(\d+)/);
        const qn = qnMatch ? Number(qnMatch[1]) : 10000;
        const ridMatch = url.match(/room_id=(\d+)/);
        const reqRid = ridMatch ? ridMatch[1] : "6";
        const realRoomId = reqRid === "6" ? 21452505 : Number(reqRid);
        return {
          body: JSON.stringify({
            code: 0,
            data: {
              room_id: realRoomId,
              live_status: 1,
              playurl_info: {
                playurl: {
                  g_qn_desc: [
                    { qn: 10000, desc: "原画" },
                    { qn: 400, desc: "蓝光" },
                    { qn: 250, desc: "超清" },
                    { qn: 150, desc: "高清" },
                  ],
                  stream: [
                    {
                      protocol_name: "http_stream",
                      format: [
                        {
                          format_name: "flv",
                          codec: [
                            {
                              codec_name: "avc",
                              current_qn: qn,
                              accept_qn: [10000, 400, 250, 150],
                              base_url: `/live_${realRoomId}_${qn}.flv`,
                              url_info: [
                                { host: "https://cdn1.bilivideo.com", extra: "?k=1" },
                                { host: "https://cdn2.bilivideo.com", extra: "?k=2" },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          }),
        };
      }
      return { body: "{}" };
    },
  });

  // Two concurrent cold requests for the same room must share ONE single getRoomPlayInfo RTT
  const [first, dup] = await Promise.all([mockInst.getStream("6"), mockInst.getStream("6")]);
  assert.equal(playInfoCalls, 1);
  assert.equal(first.live, true);
  assert.equal(first.roomId, "21452505");
  assert.equal(dup.roomId, "21452505");
  assert.equal(first.qualities[0].label, "原画");
  // Secondary qualities are lazy local proxy URLs (no extra RTTs during room switch)
  const blueRay = first.qualities.find((q) => q.label === "蓝光");
  assert.ok(blueRay);
  assert.equal(blueRay.url, "http://127.0.0.1:3001/api/bilibili/play/live.flv?roomId=21452505&qn=400");

  // Querying by real roomId hits streamCache immediately with 0 extra API calls
  const cached = await mockInst.getStream("21452505");
  assert.equal(playInfoCalls, 1);
  assert.equal(cached.roomId, "21452505");

  // Prewarming additional live rooms populates cache so switching to them takes 0 network calls
  await mockInst.prewarmLiveRooms(["10001", "10002"], 8);
  const callsAfterPrewarm = playInfoCalls;
  const r1 = await mockInst.getStream("10001");
  const r2 = await mockInst.getStream("10002");
  assert.equal(playInfoCalls, callsAfterPrewarm);
  assert.equal(r1.roomId, "10001");
  assert.equal(r2.roomId, "10002");
});
