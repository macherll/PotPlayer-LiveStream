"use strict";

module.exports = {
  name: "huajiao",
  label: "花椒",
  version: "2.0.0",
  patterns: [{ re: /huajiao\.com\/(?:l\/)?([0-9]+)/, type: "live" }],
  setup: function (ctx) {
    const httpsGet = ctx.httpsGet;
    return {
      getStream: async function (rid) {
        const id = encodeURIComponent(rid);
        const d = await httpsGet("https://h.huajiao.com/api/getFeedInfo?liveid=" + id, {
          Referer: "https://h.huajiao.com/l/index?liveid=" + id,
        });
        try {
          const data = JSON.parse(d.body).data;
          if (data && data.live && data.live.main) {
            return {
              platform: "huajiao",
              roomId: String(rid),
              live: true,
              title: (data.feed && data.feed.title) || `花椒直播 ${rid}`,
              author: (data.author && data.author.nickname) || "",
              cover: (data.feed && data.feed.image) || "",
              url: data.live.main,
              qualities: [{ label: "默认画质", detail: "默认画质 (FLV)", url: data.live.main, itag: 100 }],
            };
          }
          return { error: "花椒直播间未开播或不存在", platform: "huajiao", roomId: String(rid), live: false };
        } catch (e) {
          return { error: "花椒解析失败: " + e.message };
        }
      },
    };
  },
};
