/*
	LiveStream Favorites & Room List for PotPlayer (v3.1)
	Displays saved live rooms with live status inside PotPlayer URL List panel.
	Supports one-click real-time refresh from the top row of the list.
	Requires local server running at http://127.0.0.1:3001
*/

string SERVER = "http://127.0.0.1:3001";

string GetTitle() { return "LiveStream 收藏直播间"; }
string GetVersion() { return "3.1"; }
string GetDesc() { return "Manage favorites at http://127.0.0.1:3001/login"; }

string httpGet(string url) {
	string ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
	return HostUrlGetStringWithAPI(url, ua, "", "", true);
}

array<dictionary> GetCategorys() {
	return {
		{ { "title", "B站关注 (正在直播)" }, { "Category", "bilibili_following" } },
		{ { "title", "正在直播 (关注+收藏)" }, { "Category", "online" } },
		{ { "title", "全部收藏直播间" }, { "Category", "favorites" } },
		{ { "title", "B站 收藏" }, { "Category", "bilibili" } },
		{ { "title", "斗鱼 收藏" }, { "Category", "douyu" } },
		{ { "title", "虎牙 收藏" }, { "Category", "huya" } },
		{ { "title", "抖音 收藏" }, { "Category", "douyin" } },
		{ { "title", "Twitch 收藏" }, { "Category", "twitch" } },
		{ { "title", "AcFun 收藏" }, { "Category", "acfun" } }
	};
}

array<dictionary> GetUrlList(string Category, string Extra, string PathToken, string Query, string PageToken) {
	array<dictionary> ret;
	string cat = Category.empty() ? "favorites" : Category;
	string reqUrl = SERVER + "/api/urllist?category=" + HostUrlEncode(cat);
	if (!PathToken.empty()) {
		reqUrl += "&refresh=1";
	}
	string res = httpGet(reqUrl);
	if (res.empty()) {
		dictionary tip;
		tip["title"] = "[提示] 请先启动 LiveStream 本地服务 (start-silent.vbs / start-server.bat)";
		tip["url"] = SERVER + "/login";
		ret.insertLast(tip);
		return ret;
	}

	JsonReader reader;
	JsonValue root;
	if (reader.parse(res, root) && root.isObject()) {
		string refreshToken = root["refreshToken"].asString();
		string summary = root["summary"].asString();
		if (refreshToken.empty()) refreshToken = "refresh";

		dictionary refreshRow;
		refreshRow["title"] = "[↻ 刷新直播列表]";
		refreshRow["author"] = summary.empty() ? "点击立即拉取最新开播状态" : summary;
		refreshRow["folder"] = "1";
		refreshRow["PathToken"] = refreshToken;
		ret.insertLast(refreshRow);

		JsonValue items = root["items"];
		if (items.isArray()) {
			for (int i = 0; i < items.size(); i++) {
				JsonValue it = items[i];
				dictionary entry;
				entry["title"] = it["title"].asString();
				entry["url"] = it["url"].asString();
				string author = it["author"].asString();
				string thumb = it["thumbnail"].asString();
				if (!author.empty()) entry["author"] = author;
				if (!thumb.empty()) entry["thumbnail"] = thumb;
				ret.insertLast(entry);
			}
		}
	}

	if (ret.length() <= 1) {
		dictionary emptyTip;
		emptyTip["title"] = "[暂无直播间] 打开 http://127.0.0.1:3001/login 添加收藏";
		emptyTip["url"] = SERVER + "/login";
		ret.insertLast(emptyTip);
	}
	return ret;
}
