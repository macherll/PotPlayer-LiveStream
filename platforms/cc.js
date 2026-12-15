module.exports = {
  name: "cc",
  version: "1.0.0",
  patterns: [{ re: /cc\.163\.com\/([0-9]+)/, type: "live" }],
  setup: function(ctx) {
    var httpsGet = ctx.httpsGet;
    return {
      getStream: function(rid) {
        return httpsGet("https://api.cc.163.com/v1/activitylives/anchor/lives?anchor_ccid=" + rid, {}).then(function(d) {
          try {
            var data = JSON.parse(d.body).data;
            if (!data || !data[rid]) return { error: "room not found" };
            var channelId = data[rid].channel_id;
            if (!channelId) return { error: "channel not found" };
            return httpsGet("https://cc.163.com/live/channel/?channelids=" + channelId, {}).then(function(d2) {
              var r = JSON.parse(d2.body);
              if (r.data && r.data[0] && r.data[0].sharefile) return { url: r.data[0].sharefile };
              return { error: "stream not found" };
            });
          } catch(e) { return { error: "parse error" }; }
        });
      }
    };
  }
};
