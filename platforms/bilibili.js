"use strict";

module.exports = {
  name: "bilibili",
  label: "B站",
  version: "3.0.0",
  patterns: [
    { re: /live\.bilibili\.com\/(?:h5\/|blanc\/)?([0-9]+)/, type: "live" },
    { re: /bilibili\.com\/video\/(BV[a-zA-Z0-9]+)/, type: "video" },
  ],
  setup: function (ctx) {
    const httpsGet = ctx.httpsGet;
    const getCookie = ctx.getCookie;
    const makeStreamProxyUrl = ctx.makeStreamProxyUrl;
    const makeM3u8ProxyUrl = ctx.makeM3u8ProxyUrl;

    // Cache known room metadata (populated by getFollowingLive / fetchRoomInfo) to avoid redundant API hops on room switch
    const knownRooms = new Map();
    const ROOM_META_TTL = 10 * 60 * 1000;
    const streamCache = new Map();
    const STREAM_CACHE_TTL = 12 * 1000;

    function rememberRoomMeta(meta) {
      if (!meta || !meta.roomId) return;
      knownRooms.set(String(meta.roomId), Object.assign({}, meta, { _ts: Date.now() }));
      if (knownRooms.size > 400) {
        const now = Date.now();
        for (const [k, v] of knownRooms.entries()) {
          if (now - v._ts > ROOM_META_TTL) knownRooms.delete(k);
        }
      }
    }

    function getCachedRoomMeta(rid) {
      const m = knownRooms.get(String(rid));
      if (!m) return null;
      if (Date.now() - m._ts > ROOM_META_TTL) {
        knownRooms.delete(String(rid));
        return null;
      }
      return m;
    }

    function wrapBiliUrl(rawUrl, ref, defaultFile, altUrls) {
      if (/\.m3u8(\?|$)/i.test(rawUrl)) {
        return makeM3u8ProxyUrl(rawUrl, ref, false, altUrls);
      }
      return makeStreamProxyUrl(rawUrl, ref, false, defaultFile, altUrls);
    }

    const QN_LABELS = {
      30000: "杜比",
      25000: "真彩HDR",
      20000: "4K",
      15000: "2K",
      10000: "原画",
      400: "蓝光",
      250: "超清",
      150: "高清",
      80: "流畅",
    };

    function pickBestStreamUrl(playurl) {
      const streams = (playurl && playurl.stream) || [];
      // Prefer http_stream (FLV) then http_hls (fmp4/ts)
      const ordered = streams.slice().sort((a, b) => {
        const score = (s) => (s.protocol_name === "http_stream" ? 0 : 1);
        return score(a) - score(b);
      });
      for (const s of ordered) {
        for (const fmt of s.format || []) {
          // Prefer flv or ts over fmp4 for maximum PotPlayer compatibility
          const codecs = (fmt.codec || []).slice().sort((a, b) => {
            const cScore = (c) => (c.codec_name === "avc" ? 0 : 1);
            return cScore(a) - cScore(b);
          });
          for (const codec of codecs) {
            if (codec.url_info && codec.url_info.length > 0) {
              const urls = codec.url_info.map((u) => u.host + codec.base_url + u.extra);
              return {
                urls,
                format: fmt.format_name || "flv",
                codec: codec.codec_name || "avc",
                current_qn: codec.current_qn,
                accept_qn: codec.accept_qn || [],
              };
            }
          }
        }
      }
      return null;
    }

    async function fetchRoomInfo(rid) {
      const cookie = getCookie("bilibili");
      const headers = { Cookie: cookie, Referer: "https://live.bilibili.com/" };
      const r = await httpsGet(
        `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(rid)}`,
        headers
      );
      const data = JSON.parse(r.body);
      if (data.code === 0 && data.data) {
        const ri = data.data;
        let author = "";
        if (ri.uid) {
          try {
            const ur = await httpsGet(
              `https://api.live.bilibili.com/live_user/v1/Master/info?uid=${ri.uid}`,
              headers
            );
            const ud = JSON.parse(ur.body);
            if (ud.code === 0 && ud.data && ud.data.info) {
              author = ud.data.info.uname || "";
            }
          } catch (_) {}
        }
        const meta = {
          roomId: String(ri.room_id || rid),
          live: ri.live_status === 1,
          title: ri.title || "",
          author,
          cover: ri.user_cover || ri.keyframe || "",
          area: ri.area_name || ri.parent_area_name || "",
        };
        rememberRoomMeta(meta);
        if (String(rid) !== meta.roomId) {
          knownRooms.set(String(rid), Object.assign({}, meta, { _ts: Date.now() }));
        }
        return meta;
      }
      return null;
    }

    async function fetchPlayInfo(realRid, qn, cookie) {
      const url =
        `https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo` +
        `?room_id=${realRid}&protocol=0,1&format=0,1,2&codec=0,1&qn=${qn}&platform=web&ptype=8`;
      const r = await httpsGet(url, { Cookie: cookie, Referer: "https://live.bilibili.com/" });
      const data = JSON.parse(r.body);
      if (data.code !== 0 || !data.data || !data.data.playurl_info) return null;
      return data.data.playurl_info.playurl;
    }

    return {
      getInfo: async function (rid) {
        const info = await fetchRoomInfo(rid);
        return info || { live: false, roomId: String(rid) };
      },

      getStream: async function (rid) {
        const ridKey = String(rid);
        const cachedStream = streamCache.get(ridKey);
        if (cachedStream && Date.now() - cachedStream.ts < STREAM_CACHE_TTL) {
          return cachedStream.data;
        }

        const cookie = getCookie("bilibili");
        let info = getCachedRoomMeta(ridKey);
        let primary = null;
        let secondary400 = null;

        if (info && info.roomId) {
          // Fast path: room metadata already known -> fetch primary (10000) & 蓝光 (400) in ONE single parallel RTT!
          const [p10000, p400] = await Promise.all([
            fetchPlayInfo(info.roomId, 10000, cookie).catch(() => null),
            Promise.race([
              fetchPlayInfo(info.roomId, 400, cookie).catch(() => null),
              new Promise((resolve) => setTimeout(() => resolve(null), 500)),
            ]),
          ]);
          primary = p10000;
          secondary400 = p400;
        } else {
          // Cold room: fetch room info and primary/400 playUrl IN PARALLEL (1 RTT total)
          const [fetchedInfo, fetchedPlay, fetched400] = await Promise.all([
            fetchRoomInfo(ridKey).catch(() => null),
            fetchPlayInfo(ridKey, 10000, cookie).catch(() => null),
            Promise.race([
              fetchPlayInfo(ridKey, 400, cookie).catch(() => null),
              new Promise((resolve) => setTimeout(() => resolve(null), 500)),
            ]),
          ]);
          info = fetchedInfo;
          primary = fetchedPlay;
          secondary400 = fetched400;
          if (!primary && info && info.roomId && info.roomId !== ridKey) {
            primary = await fetchPlayInfo(info.roomId, 10000, cookie).catch(() => null);
          }
        }

        const realRid = (info && info.roomId) || ridKey;
        if (info && info.live === false) {
          return {
            error: "直播间未开播",
            platform: "bilibili",
            roomId: realRid,
            live: false,
            title: info.title,
            author: info.author,
            cover: info.cover,
          };
        }

        const picked = pickBestStreamUrl(primary);

        if (picked && picked.urls.length > 0) {
          const qnDescMap = {};
          for (const item of (primary && primary.g_qn_desc) || []) {
            qnDescMap[item.qn] = item.desc;
          }
          const qualities = [];
          const qnResults = [{ qn: picked.current_qn, picked }];
          const picked400 = pickBestStreamUrl(secondary400);
          if (picked400 && picked400.urls.length > 0 && picked400.current_qn !== picked.current_qn) {
            qnResults.push({ qn: picked400.current_qn, picked: picked400 });
          }

          const seenUrls = new Set();
          let itagBase = 200;
          for (const entry of qnResults) {
            if (!entry) continue;
            const u = entry.picked.urls[0];
            if (seenUrls.has(u)) continue;
            seenUrls.add(u);
            const altUrls = entry.picked.urls.slice(1, 3);
            const label = qnDescMap[entry.qn] || QN_LABELS[entry.qn] || `QN${entry.qn}`;
            const fmt = (entry.picked.format || "flv").toUpperCase();
            qualities.push({
              label,
              detail: `${label} (${fmt}${altUrls.length > 0 ? "·自动竞速" : ""})`,
              url: wrapBiliUrl(u, "https://live.bilibili.com/", "live.flv", altUrls),
              rawUrl: u,
              itag: itagBase--,
            });
          }

          // Add backup CDN line for the primary quality
          if (picked.urls.length > 1 && !seenUrls.has(picked.urls[1])) {
            const topLabel = qnDescMap[picked.current_qn] || QN_LABELS[picked.current_qn] || "原画";
            qualities.push({
              label: `${topLabel} (备用线路)`,
              detail: `${topLabel} 备用线路 (${(picked.format || "flv").toUpperCase()})`,
              url: wrapBiliUrl(picked.urls[1], "https://live.bilibili.com/", "live.flv"),
              rawUrl: picked.urls[1],
              itag: 50,
            });
          }

          const out = {
            platform: "bilibili",
            roomId: realRid,
            live: true,
            title: (info && info.title) || `B站直播 ${realRid}`,
            author: (info && info.author) || "",
            cover: (info && info.cover) || "",
            area: (info && info.area) || "",
            url: qualities[0] ? qualities[0].url : wrapBiliUrl(picked.urls[0], "https://live.bilibili.com/", "live.flv"),
            qualities,
            headers: { Referer: "https://live.bilibili.com/" },
          };
          streamCache.set(ridKey, { ts: Date.now(), data: out });
          if (streamCache.size > 60) streamCache.clear();
          return out;
        }

        // Fallback to v1 playUrl
        try {
          const r1 = await httpsGet(
            `https://api.live.bilibili.com/room/v1/Room/playUrl?cid=${realRid}&qn=10000&platform=web`,
            { Cookie: cookie, Referer: "https://live.bilibili.com/" }
          );
          const d1 = JSON.parse(r1.body);
          if (d1.code === 0 && d1.data && d1.data.durl && d1.data.durl.length > 0) {
            const qualities = d1.data.durl.map((item, idx) => ({
              label: idx === 0 ? "默认清晰度" : `备用线路 ${idx}`,
              detail: idx === 0 ? "默认清晰度 (FLV)" : `备用线路 ${idx} (FLV)`,
              url: wrapBiliUrl(item.url, "https://live.bilibili.com/", "live.flv"),
              rawUrl: item.url,
              itag: 100 - idx,
            }));
            return {
              platform: "bilibili",
              roomId: realRid,
              live: true,
              title: (info && info.title) || `B站直播 ${realRid}`,
              author: (info && info.author) || "",
              cover: (info && info.cover) || "",
              url: qualities[0].url,
              qualities,
              headers: { Referer: "https://live.bilibili.com/" },
            };
          }
        } catch (_) {}

        return { error: "无法获取 B站 直播流（可能未开播或需要扫码登录）" };
      },

      getVideo: async function (bvid) {
        const cookie = getCookie("bilibili");
        const r = await httpsGet(
          `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
          { Cookie: cookie, Referer: "https://www.bilibili.com/" }
        );
        const data = JSON.parse(r.body);
        if (data.code !== 0 || !data.data) return { error: "未找到该 B站 视频" };
        const info = data.data;
        const cid = info.cid || (info.pages && info.pages[0] && info.pages[0].cid);
        const avid = info.aid;
        if (!cid || !avid) return { error: "无法获取视频 cid" };

        // fnval=1 requests progressive MP4 (video + audio muxed)
        const pr = await httpsGet(
          `https://api.bilibili.com/x/player/playurl?avid=${avid}&cid=${cid}&qn=80&fnval=1&platform=html5&high_quality=1`,
          { Cookie: cookie, Referer: "https://www.bilibili.com/" }
        );
        const pd = JSON.parse(pr.body);
        if (pd.code === 0 && pd.data && pd.data.durl && pd.data.durl.length > 0) {
          const proxiedVideo = wrapBiliUrl(pd.data.durl[0].url, "https://www.bilibili.com/", "video.mp4");
          return {
            platform: "bilibili",
            roomId: bvid,
            type: "mp4",
            title: info.title || bvid,
            author: (info.owner && info.owner.name) || "",
            cover: info.pic || "",
            url: proxiedVideo,
            qualities: [
              {
                label: "高清 MP4",
                detail: "高清 MP4 (音画合一)",
                url: proxiedVideo,
                rawUrl: pd.data.durl[0].url,
                itag: 100,
              },
            ],
            headers: { Referer: "https://www.bilibili.com/" },
          };
        }
        return { error: "无法获取 B站 视频流" };
      },

      getFollowingLive: async function () {
        const cookie = getCookie("bilibili");
        if (!cookie || !cookie.trim()) {
          return { ok: false, needLogin: true, error: "尚未登录 B站，请先在控制台扫码登录", items: [], liveCount: 0 };
        }
        const headers = {
          Cookie: cookie,
          Referer: "https://live.bilibili.com/",
        };
        const items = [];
        const seen = new Set();
        let liveCount = 0;
        const maxPages = 5;
        const pageSize = 29;

        for (let page = 1; page <= maxPages; page++) {
          const r = await httpsGet(
            `https://api.live.bilibili.com/xlive/web-ucenter/user/following?page=${page}&page_size=${pageSize}&ignoreRecord=1&hit_ab=true`,
            headers
          );
          const data = JSON.parse(r.body || "{}");
          if (data.code === -101) {
            return { ok: false, needLogin: true, error: "B站登录已失效，请在控制台重新扫码登录", items: [], liveCount: 0 };
          }
          if (data.code !== 0 || !data.data) {
            return { ok: false, error: data.message || `B站接口返回异常 (${data.code})`, items, liveCount };
          }
          liveCount = Number(data.data.live_count || 0);
          const list = Array.isArray(data.data.list) ? data.data.list : [];
          let hitOffline = false;
          for (const it of list) {
            if (Number(it.live_status) !== 1) {
              hitOffline = true;
              break;
            }
            const roomId = String(it.roomid || it.room_id || "");
            if (!roomId || seen.has(roomId)) continue;
            seen.add(roomId);
            const entry = {
              platform: "bilibili",
              roomId,
              uid: String(it.uid || ""),
              author: it.uname || "",
              title: it.title || "",
              area: it.area_name_v2 || it.area_name || "",
              viewers: it.text_small || "",
              cover: it.room_cover || it.face || "",
              url: `https://live.bilibili.com/${roomId}`,
              live: true,
            };
            rememberRoomMeta(entry);
            items.push(entry);
          }
          if (hitOffline || list.length < pageSize || (liveCount > 0 && items.length >= liveCount)) {
            break;
          }
        }
        return { ok: true, liveCount: liveCount || items.length, items };
      },
    };
  },
};
