"use strict";

module.exports = {
  name: "twitch",
  label: "Twitch",
  version: "3.0.0",
  patterns: [{ re: /twitch\.tv\/([a-zA-Z0-9_]+)/, type: "live" }],
  setup: function (ctx) {
    const httpsGet = ctx.httpsGet;
    const httpsPostJSON = ctx.httpsPostJSON;
    const getCookie = ctx.getCookie;
    const getSettings = ctx.getSettings;
    const makeM3u8ProxyUrl = ctx.makeM3u8ProxyUrl;

    const PUBLIC_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";

    function buildAuthHeaders() {
      const headers = {
        "Client-Id": PUBLIC_CLIENT_ID,
        Referer: "https://www.twitch.tv/",
      };
      const cookie = getCookie("twitch");
      if (cookie) {
        // Support either raw OAuth token or cookie containing auth-token=...
        const m = cookie.match(/auth-token=([^;\s]+)/);
        if (m) headers["Authorization"] = "OAuth " + m[1];
        else if (/^[a-z0-9]{20,}$/i.test(cookie)) headers["Authorization"] = "OAuth " + cookie;
        else headers["Cookie"] = cookie;
      }
      return headers;
    }

    function parseMasterM3u8(body, useLocalProxy) {
      const lines = body.split(/\r?\n/);
      const qualities = [];
      let pendingName = "";
      let pendingRes = "";
      let pendingBw = 0;
      let itag = 200;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line.startsWith("#EXT-X-MEDIA:")) {
          const nm = line.match(/NAME="([^"]+)"/);
          if (nm) pendingName = nm[1];
        } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
          const resM = line.match(/RESOLUTION=([0-9x]+)/);
          const bwM = line.match(/BANDWIDTH=(\d+)/);
          const vidM = line.match(/VIDEO="([^"]+)"/);
          pendingRes = resM ? resM[1] : "";
          pendingBw = bwM ? parseInt(bwM[1], 10) : 0;
          if (!pendingName && vidM) pendingName = vidM[1];
        } else if (line && !line.startsWith("#")) {
          const label = pendingName || pendingRes || "Source";
          const kbps = pendingBw ? Math.round(pendingBw / 1000) + "kbps" : "";
          const detail = [label, pendingRes && pendingRes !== label ? pendingRes : "", kbps]
            .filter(Boolean)
            .join(" ");
          const playUrl = useLocalProxy
            ? makeM3u8ProxyUrl(line, "https://www.twitch.tv/", true)
            : line;
          qualities.push({
            label,
            detail: detail || label,
            url: playUrl,
            rawUrl: line,
            itag: itag--,
          });
          pendingName = "";
          pendingRes = "";
          pendingBw = 0;
        }
      }
      return qualities;
    }

    async function fetchChannelInfo(login) {
      const body = JSON.stringify({
        query: `query($login: String!) {
          user(login: $login) {
            displayName
            stream {
              title
              viewersCount
              previewImageURL(width: 640, height: 360)
              game { name }
            }
          }
        }`,
        variables: { login },
      });
      const r = await httpsPostJSON("https://gql.twitch.tv/gql", buildAuthHeaders(), body, {
        proxy: true,
      });
      const json = JSON.parse(r.body);
      const user = json && json.data && json.data.user;
      if (!user) return null;
      return {
        author: user.displayName || login,
        live: Boolean(user.stream),
        title: (user.stream && user.stream.title) || "",
        cover: (user.stream && user.stream.previewImageURL) || "",
        area: (user.stream && user.stream.game && user.stream.game.name) || "",
      };
    }

    return {
      getInfo: async function (rid) {
        const login = rid.toLowerCase();
        const info = await fetchChannelInfo(login).catch(() => null);
        return info
          ? Object.assign({ roomId: login }, info)
          : { live: false, roomId: login };
      },

      getStream: async function (rid) {
        const login = rid.toLowerCase();
        const settings = getSettings();
        const useLocalProxy = Boolean(settings && settings.proxyEnabled && settings.proxy);

        const [info, tokRes] = await Promise.all([
          fetchChannelInfo(login).catch(() => null),
          httpsPostJSON(
            "https://gql.twitch.tv/gql",
            buildAuthHeaders(),
            JSON.stringify({
              operationName: "PlaybackAccessToken",
              variables: {
                isLive: true,
                login,
                isVod: false,
                vodID: "",
                playerType: "embed",
              },
              extensions: {
                persistedQuery: {
                  version: 1,
                  sha256Hash:
                    "0828119ded1c13477966434e15800ff57ddacf13ba1911c129dc2200705b0712",
                },
              },
            }),
            { proxy: true }
          ),
        ]);

        if (info && !info.live) {
          return {
            error: "频道未开播",
            platform: "twitch",
            roomId: login,
            live: false,
            title: info.title,
            author: info.author,
            cover: info.cover,
          };
        }

        const tokJson = JSON.parse(tokRes.body);
        const tok =
          tokJson && tokJson.data && tokJson.data.streamPlaybackAccessToken;
        if (!tok || !tok.signature || !tok.value) {
          return { error: "无法获取 Twitch 播放令牌（请检查代理设置）" };
        }

        const masterUrl =
          `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(login)}.m3u8` +
          `?allow_source=true&fast_bread=true&player_backend=mediaplayer&playlist_include_framerate=true` +
          `&sig=${encodeURIComponent(tok.signature)}&supported_codecs=avc1&token=${encodeURIComponent(tok.value)}`;

        const masterRes = await httpsGet(masterUrl, {}, { proxy: true });
        if (masterRes.status !== 200 || !masterRes.body.includes("#EXTM3U")) {
          return {
            error: "频道未开播或无法获取 HLS 播放列表 (HTTP " + masterRes.status + ")",
            platform: "twitch",
            roomId: login,
            live: false,
          };
        }

        const qualities = parseMasterM3u8(masterRes.body, useLocalProxy);
        const fallbackUrl = useLocalProxy
          ? makeM3u8ProxyUrl(masterUrl, "https://www.twitch.tv/", true)
          : masterUrl;

        if (qualities.length === 0) {
          qualities.push({
            label: "Auto",
            detail: "Auto (HLS)",
            url: fallbackUrl,
            itag: 100,
          });
        }

        return {
          platform: "twitch",
          roomId: login,
          live: true,
          title: (info && info.title) || `Twitch - ${login}`,
          author: (info && info.author) || login,
          cover: (info && info.cover) || "",
          area: (info && info.area) || "",
          url: qualities[0].url,
          qualities,
        };
      },
    };
  },
};
