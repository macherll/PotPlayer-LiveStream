"use strict";

const crypto = require("crypto");
const QRCode = require("qrcode");

const BILI_TV_APPKEY = "4409e2ce8ffd12b8";
const BILI_TV_APPSEC = "59b43e04ad6965f34319062b478f83dd";

function biliTvSign(paramsObj) {
  const keys = Object.keys(paramsObj).sort();
  const qs = keys.map((k) => `${k}=${encodeURIComponent(paramsObj[k])}`).join("&");
  const sign = crypto.createHash("md5").update(qs + BILI_TV_APPSEC).digest("hex");
  return `${qs}&sign=${sign}`;
}

function createBiliAuth({ httpLib, configStore }) {
  const biliSession = { buvid: "" };

  async function biliGetBuvid() {
    if (biliSession.buvid) return biliSession.buvid;
    try {
      const r = await httpLib.request("https://api.bilibili.com/x/frontend/finger/spi", {
        settings: configStore.readConfig().settings,
      });
      const data = JSON.parse(r.body);
      if (data.code === 0 && data.data && data.data.b_3) {
        biliSession.buvid = `buvid3=${data.data.b_3}; buvid4=${data.data.b_4 || ""}`;
        return biliSession.buvid;
      }
    } catch (_) {}
    biliSession.buvid = "buvid3=" + crypto.randomUUID();
    return biliSession.buvid;
  }

  async function biliGetQR(mode) {
    const bv = await biliGetBuvid();
    if (mode === "tv") {
      const body = biliTvSign({
        appkey: BILI_TV_APPKEY,
        local_id: "0",
        ts: String(Math.floor(Date.now() / 1000)),
      });
      const r = await httpLib.request("https://passport.bilibili.com/x/passport-tv-login/qrcode/auth_code", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: bv },
        body,
        settings: configStore.readConfig().settings,
      });
      const data = JSON.parse(r.body);
      if (data.code !== 0 || !data.data) return { error: data.message || "TV QR generate failed" };
      const qrcode_image = await QRCode.toDataURL(data.data.url, { width: 256, margin: 1 });
      return {
        mode: "tv",
        qrcode_url: data.data.url,
        qrcode_key: data.data.auth_code,
        qrcode_image,
      };
    }

    const r = await httpLib.request(
      "https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header&go_url=https%3A%2F%2Fwww.bilibili.com%2F&web_location=333.1007",
      {
        headers: {
          Referer: "https://www.bilibili.com/",
          Origin: "https://www.bilibili.com",
          Cookie: bv,
        },
        settings: configStore.readConfig().settings,
      }
    );
    const data = JSON.parse(r.body);
    if (data.code !== 0 || !data.data) return { error: data.message || "QR generate failed" };
    if (r.cookies.length > 0) {
      biliSession.buvid = bv + "; " + r.cookies.map((c) => c.split(";")[0]).join("; ");
    }
    const qrcode_image = await QRCode.toDataURL(data.data.url, { width: 256, margin: 1 });
    return {
      mode: "web",
      qrcode_url: data.data.url,
      qrcode_key: data.data.qrcode_key,
      qrcode_image,
    };
  }

  async function biliPollQR(key, mode) {
    const bv = biliSession.buvid || (await biliGetBuvid());
    if (mode === "tv") {
      const body = biliTvSign({
        appkey: BILI_TV_APPKEY,
        auth_code: key,
        local_id: "0",
        ts: String(Math.floor(Date.now() / 1000)),
      });
      const r = await httpLib.request("https://passport.bilibili.com/x/passport-tv-login/qrcode/poll", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: bv },
        body,
        settings: configStore.readConfig().settings,
      });
      const data = JSON.parse(r.body);
      if (data.code === 0 && data.data && data.data.cookie_info && Array.isArray(data.data.cookie_info.cookies)) {
        const ckParts = data.data.cookie_info.cookies.map((c) => `${c.name}=${c.value}`);
        let ck = ckParts.join("; ");
        if (bv) ck = bv + "; " + ck;
        biliSession.buvid = "";
        const cfg = configStore.readConfig();
        cfg.platforms.bilibili.cookie = ck;
        if (data.data.refresh_token) cfg.platforms.bilibili.refresh_token = data.data.refresh_token;
        configStore.writeConfig(cfg);
        return { code: 0, cookie: ck, refresh_token: data.data.refresh_token || "" };
      }
      return { code: data.code, message: data.message || "" };
    }

    const r = await httpLib.request(
      "https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=" +
        encodeURIComponent(key) +
        "&source=main-fe-header",
      {
        headers: {
          Referer: "https://www.bilibili.com/",
          Origin: "https://www.bilibili.com",
          Cookie: bv,
        },
        settings: configStore.readConfig().settings,
      }
    );
    const data = JSON.parse(r.body);
    const info = data.data || {};
    if (info.code === 0) {
      let ck = r.cookies.map((c) => c.split(";")[0]).join("; ");
      if (!ck && info.url) {
        try {
          const u = new URL(info.url);
          const keep = ["DedeUserID", "DedeUserID__ckMd5", "SESSDATA", "bili_jct"];
          const pairs = keep.map((k) => (u.searchParams.get(k) ? `${k}=${u.searchParams.get(k)}` : "")).filter(Boolean);
          ck = pairs.join("; ");
        } catch (_) {}
      }
      if (bv) ck = bv + "; " + ck;
      biliSession.buvid = "";
      const cfg = configStore.readConfig();
      cfg.platforms.bilibili.cookie = ck;
      if (info.refresh_token) cfg.platforms.bilibili.refresh_token = info.refresh_token;
      configStore.writeConfig(cfg);
      return { code: 0, cookie: ck, refresh_token: info.refresh_token };
    }
    return { code: info.code !== undefined ? info.code : data.code, message: info.message || "" };
  }

  return {
    biliGetBuvid,
    biliGetQR,
    biliPollQR,
  };
}

module.exports = {
  biliTvSign,
  createBiliAuth,
};
