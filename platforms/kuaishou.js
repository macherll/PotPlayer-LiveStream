"use strict";

const crypto = require("crypto");

module.exports = {
  name: "kuaishou",
  label: "快手",
  version: "2.0.0",
  patterns: [
    { re: /live\.kuaishou\.com\/u\/([a-zA-Z0-9_-]+)/, type: "live" },
    { re: /kuaishou\.com\/(?:live|f)\/([a-zA-Z0-9_-]+)/, type: "live" },
  ],
  setup: function (ctx) {
    const httpsGet = ctx.httpsGet;
    const getCookie = ctx.getCookie;
    const fallbackDid = "did=web_" + crypto.randomBytes(16).toString("hex");
    return {
      getStream: function (rid) {
        const cookie = getCookie("kuaishou") || fallbackDid;
        const h = {
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15",
          Cookie: cookie,
        };
        return httpsGet("https://m.gifshow.com/fw/live/" + encodeURIComponent(rid), h).then(function (d) {
          const m = d.body.match(/liveStream":(.*),"obfuseData/);
          if (m) {
            try {
              const ls = JSON.parse(m[1]);
              const hls = ls.multiResolutionHlsPlayUrls;
              if (hls && hls.length > 0) {
                const qualities = hls
                  .slice()
                  .reverse()
                  .filter((x) => x.urls && x.urls[0] && x.urls[0].url)
                  .map((x, idx) => ({
                    label: x.level || `画质${idx + 1}`,
                    detail: `${x.level || "HLS"} (HLS)`,
                    url: x.urls[0].url,
                    itag: 200 - idx,
                  }));
                if (qualities.length > 0) {
                  return {
                    platform: "kuaishou",
                    roomId: rid,
                    live: true,
                    title: ls.caption || `快手直播 ${rid}`,
                    url: qualities[0].url,
                    qualities,
                  };
                }
              }
            } catch (_) {}
          }
          return { error: "快手直播间未开播或需要粘贴快手 Cookie" };
        });
      },
    };
  },
};
