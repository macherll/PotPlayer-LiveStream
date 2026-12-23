"use strict";

module.exports = {
  name: "cc",
  label: "网易CC",
  version: "2.0.0",
  patterns: [{ re: /cc\.163\.com\/([0-9]+)/, type: "live" }],
  setup: function (ctx) {
    const httpsGet = ctx.httpsGet;
    return {
      getStream: async function (rid) {
        const id = encodeURIComponent(rid);
        const d = await httpsGet("https://api.cc.163.com/v1/activitylives/anchor/lives?anchor_ccid=" + id, {});
        try {
          const data = JSON.parse(d.body).data;
          if (!data || !data[rid]) {
            return { error: "网易CC 直播间未找到或未开播", platform: "cc", roomId: String(rid), live: false };
          }
          const channelId = data[rid].channel_id;
          if (!channelId) {
            return { error: "网易CC 频道号获取失败", platform: "cc", roomId: String(rid), live: false };
          }
          const d2 = await httpsGet(
            "https://cc.163.com/live/channel/?channelids=" + encodeURIComponent(channelId),
            {}
          );
          const r = JSON.parse(d2.body);
          const item = r && r.data && r.data[0];
          if (item && item.sharefile) {
            return {
              platform: "cc",
              roomId: String(rid),
              live: true,
              title: item.title || `网易CC ${rid}`,
              author: item.nickname || "",
              cover: item.poster || "",
              url: item.sharefile,
              qualities: [{ label: "默认画质", detail: "默认画质 (FLV)", url: item.sharefile, itag: 100 }],
            };
          }
          return { error: "未获取到网易CC 直播流", platform: "cc", roomId: String(rid), live: false };
        } catch (e) {
          return { error: "网易CC 解析失败: " + e.message };
        }
      },
    };
  },
};
