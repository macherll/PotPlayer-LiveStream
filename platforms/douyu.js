"use strict";

const crypto = require("crypto");
const vm = require("vm");

function md5(s) {
  return crypto.createHash("md5").update(String(s)).digest("hex");
}

module.exports = {
  name: "douyu",
  label: "斗鱼",
  version: "3.0.0",
  patterns: [
    { re: /douyu\.com\/topic\/[^?]+\?.*?rid=([0-9]+)/, type: "live" },
    { re: /douyu\.com\/(?:beta\/)?([0-9a-zA-Z_]+)/, type: "live" },
  ],
  setup: function (ctx) {
    const httpsGet = ctx.httpsGet;
    const httpsPostForm = ctx.httpsPostForm;
    const getCookie = ctx.getCookie;
    const DID = "10000000000000000000000000001501";

    async function fetchRoomMeta(rid) {
      const r = await httpsGet(`https://www.douyu.com/betard/${encodeURIComponent(rid)}`, {
        Referer: `https://www.douyu.com/${rid}`,
      });
      const data = JSON.parse(r.body);
      const room = data && data.room;
      if (!room || !room.room_id) return null;
      return {
        roomId: String(room.room_id),
        live: room.show_status === 1 && room.videoLoop !== 1,
        title: room.room_name || "",
        author: room.nickname || "",
        cover: room.room_pic || "",
        area: (data.game && data.game.tag_name) || "",
      };
    }

    async function getSignParams(realRid) {
      const encRes = await httpsGet(`https://www.douyu.com/swf_api/homeH5Enc?rids=${realRid}`, {
        Referer: `https://www.douyu.com/${realRid}`,
      });
      const encJson = JSON.parse(encRes.body);
      const jsCode = encJson && encJson.data && encJson.data[`room${realRid}`];
      if (!jsCode) throw new Error("斗鱼签名脚本获取失败");
      const tt = Math.floor(Date.now() / 1000);
      const sandbox = Object.assign(Object.create(null), {
        CryptoJS: {
          MD5: (s) => ({ toString: () => md5(s) }),
        },
      });
      vm.runInNewContext(String(jsCode), sandbox, { timeout: 2000 });
      if (typeof sandbox.ub98484234 !== "function") {
        throw new Error("斗鱼签名函数解析失败");
      }
      return sandbox.ub98484234(realRid, DID, tt);
    }

    async function fetchRateUrl(realRid, signStr, rate, cookie) {
      const body = `${signStr}&cdn=&rate=${rate}&ver=Douyu_223061205&iar=1&ive=1&hevc=0&fa=0`;
      const headers = { Referer: `https://www.douyu.com/${realRid}` };
      if (cookie) headers.Cookie = cookie;
      const res = await httpsPostForm(
        `https://www.douyu.com/lapi/live/getH5Play/${realRid}`,
        headers,
        body
      );
      const json = JSON.parse(res.body);
      if (json.error !== 0 || !json.data || !json.data.rtmp_url || !json.data.rtmp_live) {
        return null;
      }
      return {
        url: `${json.data.rtmp_url}/${json.data.rtmp_live}`,
        rate: json.data.rate,
        multirates: json.data.multirates || [],
      };
    }

    return {
      getInfo: async function (rid) {
        const meta = await fetchRoomMeta(rid).catch(() => null);
        return meta || { live: false, roomId: String(rid) };
      },

      getStream: async function (rid) {
        const cookie = getCookie("douyu");
        const meta = await fetchRoomMeta(rid).catch(() => null);
        const realRid = (meta && meta.roomId) || rid;
        if (meta && !meta.live) {
          return {
            error: "直播间未开播（或轮播中）",
            platform: "douyu",
            roomId: realRid,
            live: false,
            title: meta.title,
            author: meta.author,
            cover: meta.cover,
          };
        }

        const signStr = await getSignParams(realRid);
        const main = await fetchRateUrl(realRid, signStr, 0, cookie);
        if (!main) {
          return { error: "未能获取斗鱼直播流，房间可能未开播或需要登录" };
        }

        const rates = (main.multirates || []).slice(0, 5);
        const qualities = [];
        const seen = new Set();

        const extraResults = await Promise.all(
          rates.map(async (item, idx) => {
            if (item.rate === main.rate || idx === 0) {
              return { name: item.name, rate: item.rate, url: main.url };
            }
            try {
              const sub = await fetchRateUrl(realRid, signStr, item.rate, cookie);
              if (sub && sub.url) return { name: item.name, rate: item.rate, url: sub.url };
            } catch (_) {}
            return null;
          })
        );

        let itag = 200;
        for (const r of extraResults) {
          if (!r || !r.url || seen.has(r.url)) continue;
          seen.add(r.url);
          qualities.push({
            label: r.name || `画质 ${r.rate}`,
            detail: `${r.name || "画质 " + r.rate} (FLV)`,
            url: r.url,
            itag: itag--,
          });
        }

        if (qualities.length === 0) {
          qualities.push({
            label: "默认画质",
            detail: "默认画质 (FLV)",
            url: main.url,
            itag: 100,
          });
        }

        return {
          platform: "douyu",
          roomId: realRid,
          live: true,
          title: (meta && meta.title) || `斗鱼直播 ${realRid}`,
          author: (meta && meta.author) || "",
          cover: (meta && meta.cover) || "",
          area: (meta && meta.area) || "",
          url: qualities[0].url,
          qualities,
          headers: { Referer: "https://www.douyu.com/" },
        };
      },
    };
  },
};
