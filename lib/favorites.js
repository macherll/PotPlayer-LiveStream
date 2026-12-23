"use strict";

const STATUS_CACHE_TTL = 15000;
const BILI_FOLLOWING_FRESH_TTL = 25000;
const BILI_FOLLOWING_STALE_TTL = 180000;

function createFavoritesService({ platformModules }) {
  const statusCache = new Map();
  let biliFollowingCache = { ts: 0, data: null };
  let biliFollowingInFlight = null;

  function _fetchBilibiliFollowingNow() {
    if (biliFollowingInFlight) {
      return biliFollowingInFlight;
    }
    const mod = platformModules.platforms["bilibili"];
    if (!mod || !mod._instance || typeof mod._instance.getFollowingLive !== "function") {
      return Promise.resolve({ ok: false, error: "B站模块未就绪", items: [], liveCount: 0 });
    }
    biliFollowingInFlight = (async () => {
      try {
        const res = await mod._instance.getFollowingLive();
        if (res && res.ok) {
          biliFollowingCache = { ts: Date.now(), data: res };
          if (typeof mod._instance.prewarmLiveRooms === "function" && Array.isArray(res.items) && res.items.length > 0) {
            const roomIds = res.items.map((x) => x.roomId).filter(Boolean);
            mod._instance.prewarmLiveRooms(roomIds, 8).catch(() => {});
          }
        }
        return res;
      } catch (e) {
        return { ok: false, error: e.message, items: [], liveCount: 0 };
      } finally {
        biliFollowingInFlight = null;
      }
    })();
    return biliFollowingInFlight;
  }

  async function getBilibiliFollowingLive(bypassCache) {
    const now = Date.now();
    const age = now - biliFollowingCache.ts;
    if (!bypassCache && biliFollowingCache.data) {
      if (age < BILI_FOLLOWING_FRESH_TTL) {
        return biliFollowingCache.data;
      }
      if (age < BILI_FOLLOWING_STALE_TTL) {
        _fetchBilibiliFollowingNow().catch(() => {});
        return biliFollowingCache.data;
      }
    }
    return _fetchBilibiliFollowingNow();
  }

  async function checkFavoriteStatus(fav, bypassCache) {
    const cacheKey = fav.url;
    const cached = statusCache.get(cacheKey);
    if (!bypassCache && cached && Date.now() - cached.ts < STATUS_CACHE_TTL) {
      return Object.assign({}, fav, cached.info);
    }
    let info = { live: false, title: "", author: "", cover: "", area: "", checked: true };
    try {
      const matched = platformModules.matchUrl(fav.url);
      if (matched) {
        const mod = platformModules.platforms[matched.platform];
        if (mod && mod._instance) {
          if (typeof mod._instance.getInfo === "function") {
            const r = await mod._instance.getInfo(matched.id);
            if (r) info = Object.assign(info, r);
          } else if (typeof mod._instance.getStream === "function") {
            const r = await mod._instance.getStream(matched.id);
            info.live = Boolean(r && r.url && !r.error);
            if (r && r.title) info.title = r.title;
            if (r && r.author) info.author = r.author;
            if (r && r.cover) info.cover = r.cover;
          }
        }
      }
    } catch (e) {
      info.error = e.message;
    }
    if (statusCache.size > 300) {
      const now = Date.now();
      for (const [k, v] of statusCache.entries()) {
        if (now - v.ts > STATUS_CACHE_TTL) statusCache.delete(k);
      }
    }
    statusCache.set(cacheKey, { ts: Date.now(), info });
    return Object.assign({}, fav, info);
  }

  function getBiliFollowingUpdatedAt() {
    return biliFollowingCache.ts;
  }

  return {
    getBilibiliFollowingLive,
    checkFavoriteStatus,
    getBiliFollowingUpdatedAt,
  };
}

module.exports = {
  createFavoritesService,
};
