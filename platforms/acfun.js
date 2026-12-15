"use strict";

const crypto = require("crypto");

module.exports = {
  name: "acfun",
  label: "AcFun",
  version: "3.0.0",
  patterns: [
    { re: /live\.acfun\.cn\/live\/([0-9]+)/, type: "live" },
    { re: /live\.acfun\.cn\/([0-9]+)/, type: "live" },
    { re: /acfun\.cn\/v\/(ac[0-9]+)/, type: "video" },
  ],
  setup: function (ctx) {
    const httpsGet = ctx.httpsGet;
    const httpsPostForm = ctx.httpsPostForm;
    const getCookie = ctx.getCookie;
    const makeM3u8ProxyUrl = ctx.makeM3u8ProxyUrl;

    let visitorCache = null;

    async function getVisitorAuth() {
      if (visitorCache && Date.now() - visitorCache.ts < 15 * 60 * 1000) {
        return visitorCache;
      }
      const home = await httpsGet("https://live.acfun.cn/", {});
      const didCookie =
        (home.cookies || [])
          .map((c) => c.split(";")[0])
          .find((c) => c.startsWith("_did=")) ||
        "_did=web_" + crypto.randomBytes(8).toString("hex");
      const did = didCookie.split("=")[1];

      const login = await httpsPostForm(
        "https://id.app.acfun.cn/rest/app/visitor/login",
        { Cookie: didCookie, Referer: "https://live.acfun.cn/" },
        "sid=acfun.api.visitor"
      );
      const lj = JSON.parse(login.body);
      if (!lj || !lj["acfun.api.visitor_st"] || !lj.userId) {
        throw new Error("AcFun 访客登录失败");
      }
      visitorCache = {
        did,
        userId: lj.userId,
        st: lj["acfun.api.visitor_st"],
        ts: Date.now(),
      };
      return visitorCache;
    }

    async function fetchLivePlay(rid) {
      const auth = await getVisitorAuth();
      const apiUrl =
        `https://api.kuaishouzt.com/rest/zt/live/web/startPlay` +
        `?subBiz=mainApp&kpn=ACFUN_APP&kpf=PC_WEB&userId=${auth.userId}` +
        `&did=${encodeURIComponent(auth.did)}` +
        `&acfun.api.visitor_st=${encodeURIComponent(auth.st)}`;
      const res = await httpsPostForm(
        apiUrl,
        { Referer: "https://live.acfun.cn/" },
        `authorId=${encodeURIComponent(rid)}&pullStreamType=FLV`
      );
      return JSON.parse(res.body);
    }

    async function fetchLiveMeta(rid) {
      try {
        const r = await httpsGet(`https://live.acfun.cn/api/live/info?authorId=${encodeURIComponent(rid)}`, {
          Referer: "https://live.acfun.cn/",
        });
        const j = JSON.parse(r.body);
        if (j && j.user) {
          return {
            title: j.title || "",
            author: j.user.name || "",
            cover: (j.coverUrls && j.coverUrls[0]) || "",
            area: (j.type && j.type.name) || "",
            live: Boolean(j.liveId),
          };
        }
      } catch (_) {}
      return null;
    }

    return {
      getInfo: async function (rid) {
        const meta = await fetchLiveMeta(rid);
        if (meta) return Object.assign({ roomId: String(rid) }, meta);
        try {
          const play = await fetchLivePlay(rid);
          return {
            roomId: String(rid),
            live: play && play.result === 1,
            title: (play && play.data && play.data.caption) || "",
          };
        } catch (_) {
          return { roomId: String(rid), live: false };
        }
      },

      getStream: async function (rid) {
        const [meta, play] = await Promise.all([
          fetchLiveMeta(rid),
          fetchLivePlay(rid).catch((e) => ({ error: e.message })),
        ]);

        if (!play || play.result !== 1 || !play.data || !play.data.videoPlayRes) {
          return {
            error: "直播间未开播或不存在",
            platform: "acfun",
            roomId: String(rid),
            live: false,
            title: (meta && meta.title) || "",
            author: (meta && meta.author) || "",
          };
        }

        const vp = JSON.parse(play.data.videoPlayRes);
        const reps =
          (vp.liveAdaptiveManifest &&
            vp.liveAdaptiveManifest[0] &&
            vp.liveAdaptiveManifest[0].adaptationSet &&
            vp.liveAdaptiveManifest[0].adaptationSet.representation) ||
          [];

        if (reps.length === 0) {
          return { error: "未获取到 AcFun 直播流地址" };
        }

        // Highest bitrate first
        reps.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
        let itag = 200;
        const qualities = reps
          .filter((r) => r && r.url)
          .map((r) => ({
            label: r.name || `${r.bitrate || ""}kbps`,
            detail: `${r.name || "直播"} (FLV)`,
            url: r.url,
            itag: itag--,
          }));

        return {
          platform: "acfun",
          roomId: String(rid),
          live: true,
          title: (play.data && play.data.caption) || (meta && meta.title) || `AcFun直播 ${rid}`,
          author: (meta && meta.author) || "",
          cover: (meta && meta.cover) || "",
          area: (meta && meta.area) || "",
          url: qualities[0].url,
          qualities,
          headers: { Referer: "https://live.acfun.cn/" },
        };
      },

      getVideo: async function (vid) {
        const acId = vid.startsWith("ac") ? vid : "ac" + vid;
        const cookie = getCookie("acfun");
        const headers = { Referer: "https://www.acfun.cn/" };
        if (cookie) headers.Cookie = cookie;

        const d = await httpsGet(`https://www.acfun.cn/v/${acId}`, headers);
        try {
          const assign = "window.pageInfo = window.videoInfo = ";
          const idx = d.body.indexOf(assign);
          if (idx < 0) return { error: "未找到 AcFun 视频信息" };
          const start = idx + assign.length;
          let depth = 0;
          let inStr = false;
          let esc = false;
          let end = -1;
          for (let i = start; i < d.body.length; i++) {
            const ch = d.body[i];
            if (inStr) {
              if (esc) esc = false;
              else if (ch === "\\") esc = true;
              else if (ch === '"') inStr = false;
              continue;
            }
            if (ch === '"') {
              inStr = true;
            } else if (ch === "{") {
              depth++;
            } else if (ch === "}") {
              depth--;
              if (depth === 0) {
                end = i;
                break;
              }
            }
          }
          if (end < 0) return { error: "解析 AcFun 视频 JSON 失败" };

          const pageInfo = JSON.parse(d.body.substring(start, end + 1));
          const cvi = pageInfo.currentVideoInfo;
          if (!cvi) return { error: "视频流信息为空" };

          const title = pageInfo.title || acId;
          const author = (pageInfo.user && pageInfo.user.name) || "";
          const cover = pageInfo.coverUrl || "";
          const qualities = [];
          let itag = 200;

          if (cvi.ksPlayJson) {
            const kpj =
              typeof cvi.ksPlayJson === "string"
                ? JSON.parse(cvi.ksPlayJson)
                : cvi.ksPlayJson;
            const reps =
              (kpj.adaptationSet &&
                kpj.adaptationSet[0] &&
                kpj.adaptationSet[0].representation) ||
              [];
            reps.sort((a, b) => (b.avgBitrate || b.id || 0) - (a.avgBitrate || a.id || 0));
            for (const rep of reps) {
              if (!rep.url) continue;
              const proxied = makeM3u8ProxyUrl(rep.url, "https://www.acfun.cn/", false);
              qualities.push({
                label: rep.qualityLabel || rep.qualityType || `${rep.height || ""}P`,
                detail: `${rep.qualityLabel || "HLS"} (代理播放)`,
                url: proxied,
                itag: itag--,
              });
            }
          }

          if (qualities.length === 0 && cvi.playUrls) {
            const urls =
              typeof cvi.playUrls === "string" ? JSON.parse(cvi.playUrls) : cvi.playUrls;
            if (urls.length > 0) {
              const raw = urls[0].url || urls[0];
              qualities.push({
                label: "默认画质",
                detail: "默认画质 (代理播放)",
                url: makeM3u8ProxyUrl(raw, "https://www.acfun.cn/", false),
                itag: 100,
              });
            }
          }

          if (qualities.length > 0) {
            return {
              platform: "acfun",
              roomId: acId,
              type: "m3u8",
              title,
              author,
              cover,
              url: qualities[0].url,
              qualities,
            };
          }
        } catch (e) {
          return { error: "AcFun 视频解析异常: " + e.message };
        }
        return { error: "未找到 AcFun 视频播放源" };
      },
    };
  },
};
