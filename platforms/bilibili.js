"use strict";

module.exports = {
  name: "bilibili",
  label: "B站",
  version: "3.2.0",
  patterns: [
    { re: /live\.bilibili\.com\/(?:h5\/|blanc\/)?([0-9]+)/, type: "live" },
    { re: /bilibili\.com\/video\/(BV[a-zA-Z0-9]+)/, type: "video" },
  ],
  setup: function (ctx) {
    const httpsGet = ctx.httpsGet;
    const getCookie = ctx.getCookie;
    const makeStreamProxyUrl = ctx.makeStreamProxyUrl;
    const makeM3u8ProxyUrl = ctx.makeM3u8ProxyUrl;
    const rankCdnUrls = typeof ctx.rankCdnUrls === "function" ? ctx.rankCdnUrls : (u) => u.slice();

    // Cache room metadata & live stream URLs with SWR so room switching is sub-millisecond on warm hits
    const knownRooms = new Map();
    const ROOM_META_TTL = 10 * 60 * 1000;
    const streamCache = new Map();
    const STREAM_FRESH_TTL = 45 * 1000;
    const STREAM_STALE_TTL = 180 * 1000;
    const inFlightStreams = new Map();

    function getPort() {
      return ctx.PORT || 3001;
    }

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

    function pruneStreamCache() {
      const now = Date.now();
      for (const [k, v] of streamCache.entries()) {
        if (now - v.ts >= STREAM_STALE_TTL) streamCache.delete(k);
      }
      while (streamCache.size > 80) {
        const oldestKey = streamCache.keys().next().value;
        if (!oldestKey) break;
        streamCache.delete(oldestKey);
      }
    }

    function rememberStream(keys, data) {
      pruneStreamCache();
      const entry = { ts: Date.now(), data };
      for (const k of keys) {
        if (k) streamCache.set(String(k), entry);
      }
    }

    function dedupeAndRankUrls(urls) {
      const ranked = rankCdnUrls(urls || []);
      const seenHosts = new Set();
      const distinct = [];
      const rest = [];
      for (const u of ranked) {
        let host = "";
        try {
          host = new URL(u).hostname.toLowerCase();
        } catch (_) {}
        if (host && !seenHosts.has(host)) {
          seenHosts.add(host);
          distinct.push(u);
        } else {
          rest.push(u);
        }
      }
      return distinct.concat(rest);
    }

    function wrapBiliUrl(rawUrl, ref, defaultFile, altUrls, refreshUrls) {
      if (/\.m3u8(\?|$)/i.test(rawUrl)) {
        return makeM3u8ProxyUrl(rawUrl, ref, false, altUrls);
      }
      return makeStreamProxyUrl(rawUrl, ref, false, defaultFile, altUrls, refreshUrls);
    }

    function makeLazyQualityUrl(roomId, qn) {
      return `http://127.0.0.1:${getPort()}/api/bilibili/play/live.flv?roomId=${encodeURIComponent(roomId)}&qn=${encodeURIComponent(qn)}`;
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
      // Prefer http_stream (FLV) for lowest time-to-first-frame, then http_hls
      const ordered = streams.slice().sort((a, b) => {
        const score = (s) => (s.protocol_name === "http_stream" ? 0 : 1);
        return score(a) - score(b);
      });
      for (const s of ordered) {
        const formats = (s.format || []).slice().sort((a, b) => {
          const fScore = (f) => (f.format_name === "flv" ? 0 : f.format_name === "ts" ? 1 : 2);
          return fScore(a) - fScore(b);
        });
        for (const fmt of formats) {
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

    async function fetchRoomInfo(rid, masterTimeoutMs = 1500) {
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
            const ur = await Promise.race([
              httpsGet(`https://api.live.bilibili.com/live_user/v1/Master/info?uid=${ri.uid}`, headers),
              new Promise((resolve) => setTimeout(() => resolve(null), masterTimeoutMs)),
            ]);
            if (ur && ur.body) {
              const ud = JSON.parse(ur.body);
              if (ud.code === 0 && ud.data && ud.data.info) {
                author = ud.data.info.uname || "";
              }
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

    async function fetchPlayInfoFull(rid, qn, cookie) {
      const url =
        `https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo` +
        `?room_id=${encodeURIComponent(rid)}&protocol=0,1&format=0,1,2&codec=0,1&qn=${encodeURIComponent(qn)}&platform=web&ptype=8`;
      const r = await httpsGet(url, { Cookie: cookie, Referer: "https://live.bilibili.com/" });
      const data = JSON.parse(r.body);
      if (data.code !== 0 || !data.data) return null;
      const d = data.data;
      return {
        roomId: d.room_id ? String(d.room_id) : String(rid),
        liveStatus: typeof d.live_status === "number" ? d.live_status : undefined,
        uid: d.uid ? String(d.uid) : "",
        playurl: d.playurl_info ? d.playurl_info.playurl : null,
      };
    }

    async function resolveQualityUrls(roomId, qn) {
      const cookie = getCookie("bilibili");
      const res = await fetchPlayInfoFull(roomId, qn || 10000, cookie);
      if (!res || !res.playurl) return null;
      const picked = pickBestStreamUrl(res.playurl);
      if (!picked || !picked.urls.length) return null;
      const ranked = dedupeAndRankUrls(picked.urls);
      return {
        urls: ranked,
        format: picked.format || "flv",
        current_qn: picked.current_qn,
      };
    }

    async function fetchAndBuildStream(ridKey) {
      const cookie = getCookie("bilibili");
      let info = getCachedRoomMeta(ridKey);
      const targetRid = (info && info.roomId) || ridKey;

      // 1-RTT primary path: fetch playInfo immediately; only fetch cold room metadata in parallel with a short budget
      let metaPromise = null;
      if (!info) {
        metaPromise = fetchRoomInfo(ridKey, 350).catch(() => null);
      }

      const playRes = await fetchPlayInfoFull(targetRid, 10000, cookie).catch(() => null);

      // Give cold metadata a short 120ms tail window after playInfo finishes; never stall playback waiting for Master/info
      if (!info && metaPromise) {
        info = await Promise.race([
          metaPromise,
          new Promise((resolve) => setTimeout(() => resolve(null), 120)),
        ]);
      }

      const realRid = (playRes && playRes.roomId) || (info && info.roomId) || ridKey;
      const isOffline =
        (playRes && playRes.liveStatus !== undefined && playRes.liveStatus !== 1) ||
        (info && info.live === false);

      if (isOffline) {
        return {
          error: "直播间未开播",
          platform: "bilibili",
          roomId: realRid,
          live: false,
          title: (info && info.title) || "",
          author: (info && info.author) || "",
          cover: (info && info.cover) || "",
        };
      }

      const primary = playRes && playRes.playurl;
      const picked = pickBestStreamUrl(primary);

      if (picked && picked.urls.length > 0) {
        const qnDescMap = {};
        for (const item of (primary && primary.g_qn_desc) || []) {
          qnDescMap[item.qn] = item.desc;
        }

        const rankedUrls = dedupeAndRankUrls(picked.urls);
        const primaryUrl = rankedUrls[0];
        const altUrls = rankedUrls.slice(1, 3);
        const topLabel = qnDescMap[picked.current_qn] || QN_LABELS[picked.current_qn] || `QN${picked.current_qn}`;
        const fmt = (picked.format || "flv").toUpperCase();

        // Auto-refresh callback in case a cached/prewarmed CDN auth URL expires mid-session
        const refreshPrimaryUrls = async () => {
          const fresh = await resolveQualityUrls(realRid, picked.current_qn || 10000).catch(() => null);
          return fresh && fresh.urls && fresh.urls.length > 0 ? fresh.urls.slice(0, 3) : null;
        };

        const qualities = [
          {
            label: topLabel,
            detail: `${topLabel} (${fmt}${altUrls.length > 0 ? "·自动竞速" : ""})`,
            url: wrapBiliUrl(primaryUrl, "https://live.bilibili.com/", "live.flv", altUrls, refreshPrimaryUrls),
            rawUrl: primaryUrl,
            itag: 200,
          },
        ];

        // Expose all other available qualities as lazy on-demand local URLs (0 extra RTTs during room switch!)
        const otherQns = (picked.accept_qn || [])
          .filter((qn) => qn !== picked.current_qn && [30000, 25000, 20000, 15000, 10000, 400, 250, 150, 80].includes(qn))
          .sort((a, b) => b - a);

        let itagBase = 199;
        for (const qn of otherQns) {
          const label = qnDescMap[qn] || QN_LABELS[qn] || `QN${qn}`;
          qualities.push({
            label,
            detail: `${label} (${fmt}·按需切换)`,
            url: makeLazyQualityUrl(realRid, qn),
            itag: itagBase--,
          });
        }

        // Backup CDN line for the primary quality
        if (rankedUrls.length > 1) {
          qualities.push({
            label: `${topLabel} (备用线路)`,
            detail: `${topLabel} 备用线路 (${fmt})`,
            url: wrapBiliUrl(rankedUrls[1], "https://live.bilibili.com/", "live.flv"),
            rawUrl: rankedUrls[1],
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
          url: qualities[0].url,
          qualities,
          headers: { Referer: "https://live.bilibili.com/" },
        };
        rememberStream([ridKey, realRid], out);
        return out;
      }

      // Fallback to v1 playUrl
      try {
        const r1 = await httpsGet(
          `https://api.live.bilibili.com/room/v1/Room/playUrl?cid=${encodeURIComponent(realRid)}&qn=10000&platform=web`,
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
          const out = {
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
          rememberStream([ridKey, realRid], out);
          return out;
        }
      } catch (_) {}

      return { error: "无法获取 B站 直播流（可能未开播或需要扫码登录）" };
    }

    function getStreamDedup(ridKey) {
      const existing = inFlightStreams.get(ridKey);
      if (existing) return existing;
      const p = fetchAndBuildStream(ridKey).finally(() => {
        if (inFlightStreams.get(ridKey) === p) {
          inFlightStreams.delete(ridKey);
        }
      });
      inFlightStreams.set(ridKey, p);
      return p;
    }

    async function prewarmLiveRooms(roomIds, maxCount = 8) {
      const list = Array.from(new Set((roomIds || []).map((id) => String(id)).filter(Boolean))).slice(0, maxCount);
      if (list.length === 0) return;
      const now = Date.now();
      const pending = list.filter((rid) => {
        const c = streamCache.get(rid);
        return !c || now - c.ts >= STREAM_FRESH_TTL;
      });
      if (pending.length === 0) return;

      const concurrency = 3;
      let cursor = 0;
      async function worker() {
        while (cursor < pending.length) {
          const rid = pending[cursor++];
          try {
            await getStreamDedup(rid);
          } catch (_) {}
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));
    }

    return {
      getInfo: async function (rid) {
        const info = await fetchRoomInfo(rid);
        return info || { live: false, roomId: String(rid) };
      },

      getStream: async function (rid) {
        const ridKey = String(rid);
        const cached = streamCache.get(ridKey);
        if (cached) {
          const age = Date.now() - cached.ts;
          if (age < STREAM_FRESH_TTL) {
            return cached.data;
          }
          if (age < STREAM_STALE_TTL) {
            // Stale-While-Revalidate: return immediately (<1ms) and silently refresh in background
            getStreamDedup(ridKey).catch(() => {});
            return cached.data;
          }
        }
        return getStreamDedup(ridKey);
      },

      resolveQualityUrls,
      prewarmLiveRooms,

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
