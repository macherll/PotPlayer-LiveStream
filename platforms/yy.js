module.exports = {
  name: "yy",
  version: "1.0.0",
  patterns: [{ re: /yy\.com\/([0-9]+)/, type: "live" }],
  setup: function(ctx) {
    var httpsGet = ctx.httpsGet;
    return {
      getStream: function(rid) {
        var h = { Referer: "https://wap.yy.com/mobileweb/" + rid };
        return httpsGet("https://interface.yy.com/hls/new/get/" + rid + "/" + rid + "/1200?source=wapyy&callback=", h).then(function(d) {
          try {
            var data = JSON.parse(d.body.slice(1, -1));
            if (data.hls) {
              var xv = data.video.replace(/_0_\d+_0/g, "_0_0_0");
              var xa = data.audio;
              return httpsGet("https://interface.yy.com/hls/get/stream/15013/" + xv + "/15013/" + xa + "?source=h5player&type=m3u8", {}).then(function(d2) {
                var r = JSON.parse(d2.body);
                if (r.hls) return { url: r.hls };
                return { error: "stream not available" };
              });
            }
            return { error: "room offline" };
          } catch(e) { return { error: "parse error: " + e.message }; }
        });
      }
    };
  }
};
