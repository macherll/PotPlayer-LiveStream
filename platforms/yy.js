"use strict";

module.exports = {
  name: "yy",
  label: "YY",
  version: "2.0.0",
  patterns: [{ re: /yy\.com\/([0-9]+)/, type: "live" }],
  setup: function (ctx) {
    const httpsGet = ctx.httpsGet;
    return {
      getStream: async function (rid) {
        const id = encodeURIComponent(rid);
        const h = { Referer: "https://wap.yy.com/mobileweb/" + id };
        const d = await httpsGet(
          `https://interface.yy.com/hls/new/get/${id}/${id}/1200?source=wapyy&callback=`,
          h
        );
        try {
          const trimmed = String(d.body || "").trim();
          const jsonText = trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed.slice(1, -1) : trimmed;
          const data = JSON.parse(jsonText);
          if (data && data.hls && data.video) {
            const xv = String(data.video).replace(/_0_\d+_0/g, "_0_0_0");
            const xa = encodeURIComponent(data.audio || "");
            const d2 = await httpsGet(
              `https://interface.yy.com/hls/get/stream/15013/${encodeURIComponent(xv)}/15013/${xa}?source=h5player&type=m3u8`,
              {}
            );
            const r = JSON.parse(d2.body);
            if (r && r.hls) {
              return {
                platform: "yy",
                roomId: String(rid),
                live: true,
                title: `YY直播 ${rid}`,
                url: r.hls,
                qualities: [{ label: "默认画质", detail: "默认画质 (HLS)", url: r.hls, itag: 100 }],
              };
            }
            return { error: "YY 直播流不可用", platform: "yy", roomId: String(rid), live: false };
          }
          return { error: "YY 直播间未开播", platform: "yy", roomId: String(rid), live: false };
        } catch (e) {
          return { error: "YY 解析失败: " + e.message };
        }
      },
    };
  },
};
