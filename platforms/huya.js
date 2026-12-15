"use strict";

const crypto = require("crypto");

function md5(s) {
  return crypto.createHash("md5").update(String(s)).digest("hex");
}

module.exports = {
  name: "huya",
  label: "虎牙",
  version: "3.0.0",
  patterns: [{ re: /huya\.com\/([0-9a-zA-Z_-]+)/, type: "live" }],
  setup: function (ctx) {
    const httpsGet = ctx.httpsGet;
    const getCookie = ctx.getCookie;

    function buildSignedUrl(base, ratio) {
      if (!base || !base.sFlvUrl || !base.sStreamName) return "";
      const uid = String(1460000000000 + Math.floor(Math.random() * 100000000));
      const seqid = String(parseInt(uid, 10) + Date.now());
      const rawAnti = String(base.sFlvAntiCode || "").replace(/&amp;/g, "&");
      const params = new URLSearchParams(rawAnti);
      const ctype = params.get("ctype") || "huya_live";
      const fsVal = params.get("fs") || "";
      const tVal = params.get("t") || "100";
      const wsTime = (Math.floor(Date.now() / 1000) + 21600).toString(16);

      let wsSecret = params.get("wsSecret") || "";
      const fmEnc = params.get("fm");
      if (fmEnc) {
        try {
          const fmRaw = Buffer.from(decodeURIComponent(fmEnc), "base64").toString("utf8");
          const ss = md5(`${seqid}|${ctype}|${tVal}`);
          const origin = fmRaw
            .replace("$0", uid)
            .replace("$1", base.sStreamName)
            .replace("$2", ss)
            .replace("$3", wsTime);
          wsSecret = md5(origin);
        } catch (_) {}
      }

      const qs = new URLSearchParams({
        wsSecret,
        wsTime,
        seqid,
        ctype,
        ver: "1",
        fs: fsVal,
        t: tVal,
        u: uid,
      });
      if (ratio && Number(ratio) > 0) qs.set("ratio", String(ratio));
      const baseHost = String(base.sFlvUrl).replace(/^http:\/\//i, "https://");
      return `${baseHost}/${base.sStreamName}.${base.sFlvUrlSuffix || "flv"}?${qs.toString()}`;
    }

    async function fetchProfile(rid) {
      const cookie = getCookie("huya");
      const headers = { Referer: `https://www.huya.com/${rid}` };
      if (cookie) headers.Cookie = cookie;
      const r = await httpsGet(
        `https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=${encodeURIComponent(rid)}`,
        headers
      );
      const json = JSON.parse(r.body);
      if (json.status !== 200 || !json.data) return null;
      return json.data;
    }

    return {
      getInfo: async function (rid) {
        const data = await fetchProfile(rid).catch(() => null);
        if (!data) return { live: false, roomId: String(rid) };
        const li = data.liveData || {};
        return {
          live: data.liveStatus === "ON",
          roomId: String(li.profileRoom || rid),
          title: li.introduction || "",
          author: li.nick || "",
          cover: li.screenshot || "",
          area: li.gameFullName || "",
        };
      },

      getStream: async function (rid) {
        const data = await fetchProfile(rid);
        if (!data) return { error: "未找到虎牙直播间" };

        const li = data.liveData || {};
        const title = li.introduction || `虎牙直播 ${rid}`;
        const author = li.nick || "";
        const cover = li.screenshot || "";
        const area = li.gameFullName || "";

        if (data.liveStatus !== "ON") {
          return {
            error: "直播间未开播",
            platform: "huya",
            roomId: String(li.profileRoom || rid),
            live: false,
            title,
            author,
            cover,
          };
        }

        const baseList = (data.stream && data.stream.baseSteamInfoList) || [];
        const rateArray =
          (data.stream && data.stream.flv && data.stream.flv.rateArray) || [];

        if (baseList.length === 0) {
          return { error: "未能获取到虎牙流信息" };
        }

        const primaryBase = baseList[0];
        const qualities = [];
        let itag = 200;

        if (rateArray.length > 0) {
          for (const rate of rateArray) {
            const url = buildSignedUrl(primaryBase, rate.iBitRate);
            if (!url) continue;
            const label = rate.sDisplayName || (rate.iBitRate === 0 ? "原画" : `${rate.iBitRate}K`);
            qualities.push({
              label,
              detail: `${label} (${primaryBase.sCdnType || "FLV"})`,
              url,
              itag: itag--,
            });
          }
        } else {
          const url = buildSignedUrl(primaryBase, 0);
          if (url) {
            qualities.push({
              label: "原画",
              detail: `原画 (${primaryBase.sCdnType || "FLV"})`,
              url,
              itag: itag--,
            });
          }
        }

        // Add backup CDN lines for top quality
        for (let i = 1; i < Math.min(baseList.length, 3); i++) {
          const b = baseList[i];
          const u = buildSignedUrl(b, 0);
          if (u) {
            const cdn = b.sCdnType || `线路${i + 1}`;
            qualities.push({
              label: `原画 (${cdn})`,
              detail: `原画 备用线路 (${cdn})`,
              url: u,
              itag: 60 - i,
            });
          }
        }

        if (qualities.length === 0) {
          return { error: "虎牙签名生成失败" };
        }

        return {
          platform: "huya",
          roomId: String(li.profileRoom || rid),
          live: true,
          title,
          author,
          cover,
          area,
          url: qualities[0].url,
          qualities,
          headers: { Referer: "https://www.huya.com/" },
        };
      },
    };
  },
};
