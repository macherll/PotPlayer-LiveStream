"use strict";

const crypto = require("crypto");

module.exports = {
  name: "douyin",
  label: "抖音",
  version: "3.0.0",
  patterns: [{ re: /live\.douyin\.com\/([0-9a-zA-Z_-]+)/, type: "live" }],
  setup: function (ctx) {
    const httpsGet = ctx.httpsGet;
    const getCookie = ctx.getCookie;

    let cachedTtwid = "";
    let ttwidTs = 0;

    async function ensureCookie() {
      const userCookie = getCookie("douyin");
      if (userCookie && userCookie.includes("ttwid=")) {
        return userCookie;
      }
      if (!cachedTtwid || Date.now() - ttwidTs > 30 * 60 * 1000) {
        const nonce = crypto.randomBytes(10).toString("hex");
        const r = await httpsGet("https://live.douyin.com/", {
          Cookie: `__ac_nonce=${nonce}`,
        });
        const ttwid = (r.cookies || [])
          .map((c) => c.split(";")[0])
          .find((c) => c.startsWith("ttwid="));
        if (ttwid) {
          cachedTtwid = `${ttwid}; __ac_nonce=${nonce}`;
          ttwidTs = Date.now();
        }
      }
      if (userCookie && cachedTtwid) return `${userCookie}; ${cachedTtwid}`;
      return cachedTtwid || userCookie || "__ac_nonce=0674567890abcdef12345";
    }

    async function fetchEnterData(rid) {
      const cookie = await ensureCookie();
      const apiUrl =
        "https://live.douyin.com/webcast/room/web/enter/" +
        "?aid=6383&app_name=douyin_web&live_id=1&device_platform=web&language=zh-CN" +
        "&enter_from=web_live&cookie_enabled=true&screen_width=1920&screen_height=1080" +
        "&browser_language=zh-CN&browser_platform=Win32&browser_name=Chrome&browser_version=131.0.0.0" +
        "&web_rid=" +
        encodeURIComponent(rid);
      const r = await httpsGet(apiUrl, {
        Cookie: cookie,
        Referer: `https://live.douyin.com/${rid}`,
      });
      const json = JSON.parse(r.body);
      const room = json && json.data && json.data.data && json.data.data[0];
      const user = (json && json.data && json.data.user) || (room && room.owner) || {};
      return { room, user };
    }

    const QUALITY_MAP = [
      ["ORIGIN", "原画"],
      ["FULL_HD1", "蓝光"],
      ["HD1", "超清"],
      ["SD1", "高清"],
      ["SD2", "标清"],
    ];

    function extractQualities(streamUrl) {
      const qualities = [];
      const seen = new Set();
      let itag = 200;

      // Try extracting ORIGIN from live_core_sdk_data first
      try {
        const rawSdk =
          streamUrl &&
          streamUrl.live_core_sdk_data &&
          streamUrl.live_core_sdk_data.pull_data &&
          streamUrl.live_core_sdk_data.pull_data.stream_data;
        if (rawSdk) {
          const parsed = typeof rawSdk === "string" ? JSON.parse(rawSdk) : rawSdk;
          const originMain = parsed && parsed.data && parsed.data.origin && parsed.data.origin.main;
          if (originMain && originMain.flv) {
            seen.add(originMain.flv);
            qualities.push({
              label: "原画",
              detail: "原画 (FLV)",
              url: originMain.flv,
              itag: itag--,
            });
          }
        }
      } catch (_) {}

      const flvMap = (streamUrl && streamUrl.flv_pull_url) || {};
      for (const [key, label] of QUALITY_MAP) {
        const u = flvMap[key];
        if (u && !seen.has(u)) {
          seen.add(u);
          qualities.push({
            label,
            detail: `${label} (FLV)`,
            url: u,
            itag: itag--,
          });
        }
      }

      // Any remaining keys in flv_pull_url
      for (const key of Object.keys(flvMap)) {
        const u = flvMap[key];
        if (u && !seen.has(u)) {
          seen.add(u);
          qualities.push({
            label: key,
            detail: `${key} (FLV)`,
            url: u,
            itag: itag--,
          });
        }
      }

      // HLS fallback
      if (qualities.length === 0) {
        const hlsMap = (streamUrl && streamUrl.hls_pull_url_map) || {};
        for (const [key, label] of QUALITY_MAP) {
          const u = hlsMap[key];
          if (u && !seen.has(u)) {
            seen.add(u);
            qualities.push({
              label,
              detail: `${label} (HLS)`,
              url: u,
              itag: itag--,
            });
          }
        }
      }

      return qualities;
    }

    return {
      getInfo: async function (rid) {
        try {
          const { room, user } = await fetchEnterData(rid);
          if (!room) return { live: false, roomId: String(rid) };
          return {
            live: room.status === 2,
            roomId: String(rid),
            title: room.title || "",
            author: user.nickname || "",
            cover: (room.cover && room.cover.url_list && room.cover.url_list[0]) || "",
          };
        } catch (_) {
          return { live: false, roomId: String(rid) };
        }
      },

      getStream: async function (rid) {
        try {
          const { room, user } = await fetchEnterData(rid);
          if (room) {
            const title = room.title || `抖音直播 ${rid}`;
            const author = user.nickname || "";
            const cover = (room.cover && room.cover.url_list && room.cover.url_list[0]) || "";
            if (room.status !== 2) {
              return {
                error: "直播间未开播",
                platform: "douyin",
                roomId: String(rid),
                live: false,
                title,
                author,
                cover,
              };
            }
            const qualities = extractQualities(room.stream_url);
            if (qualities.length > 0) {
              return {
                platform: "douyin",
                roomId: String(rid),
                live: true,
                title,
                author,
                cover,
                url: qualities[0].url,
                qualities,
                headers: { Referer: "https://live.douyin.com/" },
              };
            }
          }
        } catch (_) {}

        // Fallback: scrape room HTML
        try {
          const cookie = await ensureCookie();
          const page = await httpsGet(`https://live.douyin.com/${encodeURIComponent(rid)}`, {
            Cookie: cookie,
            Referer: "https://live.douyin.com/",
          });
          const m = page.body.match(/https?:\\?\/\\?\/[^"\\]+\.flv[^"\\]*/);
          if (m) {
            const cleanUrl = m[0].replace(/\\\//g, "/").replace(/\\u0026/g, "&");
            return {
              platform: "douyin",
              roomId: String(rid),
              live: true,
              title: `抖音直播 ${rid}`,
              author: "",
              url: cleanUrl,
              qualities: [{ label: "默认画质", detail: "默认画质 (FLV)", url: cleanUrl, itag: 100 }],
              headers: { Referer: "https://live.douyin.com/" },
            };
          }
        } catch (_) {}

        return { error: "未能获取抖音直播流（房间未开播或需要粘贴抖音 Cookie）" };
      },
    };
  },
};
