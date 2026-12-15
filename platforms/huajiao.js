module.exports = {
  name: "huajiao",
  version: "1.0.0",
  patterns: [{ re: /huajiao\.com\/([0-9]+)/, type: "live" }],
  setup: function(ctx) {
    var httpsGet = ctx.httpsGet;
    return {
      getStream: function(rid) {
        return httpsGet("https://h.huajiao.com/api/getFeedInfo?liveid=" + rid, { Referer: "https://h.huajiao.com/l/index?liveid=" + rid }).then(function(d) {
          try {
            var data = JSON.parse(d.body).data;
            if (data && data.live && data.live.main) return { url: data.live.main };
            return { error: "room offline or not found" };
          } catch(e) { return { error: "parse error" }; }
        });
      }
    };
  }
};
