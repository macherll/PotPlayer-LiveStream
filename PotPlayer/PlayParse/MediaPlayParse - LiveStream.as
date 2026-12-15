/*
	LiveStream Media Parse Plugin for PotPlayer (v3.0)
	Supports: Bilibili / Douyu / Huya / Douyin / Twitch / AcFun / Kuaishou / YY / CC / Huajiao
	Requires local server running at http://localhost:3001
*/

string SERVER = "http://127.0.0.1:3001";
int status = 0;

void OnInitialize() {
	HostSetUrlHeaderHTTP("bilivideo.com", "Referer: https://live.bilibili.com/\r\n");
	HostSetUrlHeaderHTTP("bilivideo.cn", "Referer: https://live.bilibili.com/\r\n");
	HostSetUrlHeaderHTTP("bilibili.com", "Referer: https://www.bilibili.com/\r\n");
	HostSetUrlHeaderHTTP("douyucdn.cn", "Referer: https://www.douyu.com/\r\n");
	HostSetUrlHeaderHTTP("douyucdn2.cn", "Referer: https://www.douyu.com/\r\n");
	HostSetUrlHeaderHTTP("huya.com", "Referer: https://www.huya.com/\r\n");
	HostSetUrlHeaderHTTP("msstatic.com", "Referer: https://www.huya.com/\r\n");
	HostSetUrlHeaderHTTP("douyinliving.com", "Referer: https://live.douyin.com/\r\n");
	HostSetUrlHeaderHTTP("douyincdn.com", "Referer: https://live.douyin.com/\r\n");
	HostSetUrlHeaderHTTP("acfun.cn", "Referer: https://www.acfun.cn/\r\n");
	HostSetUrlHeaderHTTP("kuaishouzt.com", "Referer: https://live.acfun.cn/\r\n");
}

string GetTitle() { return "LiveStream"; }
string GetVersion() { return "3.0"; }
string GetDesc() { return "Multi-Platform Live: Bilibili / Douyu / Huya / Douyin / Twitch / AcFun"; }
string GetLoginTitle() { return "LiveStream Server Settings"; }
string GetLoginDesc() { return "Default server is http://localhost:3001 (leave empty to use default)"; }
string GetUserText() { return "Server URL (optional)"; }
string GetPasswordText() { return ""; }

string httpGet(string url) {
	string ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
	return HostUrlGetStringWithAPI(url, ua, "", "", true);
}

string httpPostJson(string url, string body) {
	string ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
	string headers = "Content-Type: application/json\r\n";
	return HostUrlGetStringWithAPI(url, ua, headers, body, true);
}

string jsonEscape(const string &in s) {
	string outStr = "";
	for (uint i = 0; i < s.length(); i++) {
		string ch = s.substr(i, 1);
		if (ch == "\\") outStr += "\\\\";
		else if (ch == "\"") outStr += "\\\"";
		else if (ch == "\r") outStr += "\\r";
		else if (ch == "\n") outStr += "\\n";
		else outStr += ch;
	}
	return outStr;
}

string resolveServer(const string &in user) {
	if (!user.empty() && user.find("http") == 0) {
		SERVER = user;
		while (SERVER.length() > 0 && SERVER.substr(SERVER.length() - 1, 1) == "/") {
			SERVER = SERVER.substr(0, SERVER.length() - 1);
		}
	}
	return SERVER;
}

string ServerCheck(string User, string Pass) {
	string srv = resolveServer(User);
	string res = httpGet(srv + "/api/status");
	if (res.empty()) {
		return "Server not running!\nPlease run start-silent.vbs or start-server.bat.\nExpected: " + srv;
	}
	JsonReader reader;
	JsonValue root;
	if (!reader.parse(res, root) || !root.isObject() || !root["ok"].asBool()) {
		return "Invalid response from server: " + srv;
	}
	string info = "Server OK (v" + root["version"].asString() + ")\n";
	info += "Proxy: " + root["proxy"].asString() + "\n";
	info += "Favorites: " + root["favoritesCount"].asInt() + "\n\n";
	JsonValue ck = root["cookies"];
	if (ck.isObject()) {
		array<string> plats = { "bilibili", "douyu", "huya", "douyin", "twitch", "acfun" };
		for (uint i = 0; i < plats.length(); i++) {
			string p = plats[i];
			bool has = ck[p].asBool();
			info += "[" + p + "] " + (has ? "Cookie OK" : "Guest") + "\n";
		}
	}
	info += "\nConsole: " + srv + "/login";
	return info;
}

string ServerLogin(string User, string Pass) {
	resolveServer(User);
	return ServerCheck(User, Pass);
}

void ServerLogout() {}

bool PlayitemCheck(const string &in path) {
	status = 0;
	if (path.find("live.bilibili.com") >= 0) return true;
	if (path.find("bilibili.com/video") >= 0) return true;
	if (path.find("b23.tv") >= 0) return true;
	if (path.find("douyu.com") >= 0) return true;
	if (path.find("huya.com") >= 0) return true;
	if (path.find("live.douyin.com") >= 0) return true;
	if (path.find("v.douyin.com") >= 0) return true;
	if (path.find("twitch.tv") >= 0) return true;
	if (path.find("live.acfun.cn") >= 0) return true;
	if (path.find("acfun.cn/v/") >= 0) return true;
	if (path.find("live.kuaishou.com") >= 0) return true;
	if (path.find("kuaishou.com/live") >= 0) return true;
	if (path.find("yy.com") >= 0) return true;
	if (path.find("cc.163.com") >= 0) return true;
	if (path.find("huajiao.com") >= 0) return true;
	return false;
}

string PlayitemParse(const string &in path, dictionary &MetaData, array<dictionary> &QualityList) {
	status = 2;
	string api = SERVER + "/api/detect";
	string payload = "{\"url\":\"" + jsonEscape(path) + "\"}";
	status = 3;
	string res = httpPostJson(api, payload);
	if (res.empty()) return "";

	JsonReader reader;
	JsonValue root;
	if (!reader.parse(res, root) || !root.isObject()) return "";

	string playUrl = root["url"].asString();
	if (playUrl.empty()) return "";

	string title = root["title"].asString();
	string author = root["author"].asString();
	string area = root["area"].asString();
	string cover = root["cover"].asString();

	if (!author.empty() && !title.empty()) {
		MetaData["title"] = "[" + author + "] " + title;
	} else if (!title.empty()) {
		MetaData["title"] = title;
	} else if (!author.empty()) {
		MetaData["title"] = author;
	} else {
		MetaData["title"] = "LiveStream";
	}
	if (!author.empty()) MetaData["author"] = author;
	if (!area.empty() && !title.empty()) MetaData["content"] = area + " | " + title;
	else if (!title.empty()) MetaData["content"] = title;
	if (!cover.empty()) MetaData["thumbnail"] = cover;
	MetaData["webUrl"] = path;

	if (@QualityList !is null) {
		JsonValue qs = root["qualities"];
		if (qs.isArray() && qs.size() > 0) {
			for (int i = 0; i < qs.size(); i++) {
				JsonValue item = qs[i];
				string qUrl = item["url"].asString();
				if (qUrl.empty()) continue;
				string qLabel = item["label"].asString();
				string qDetail = item["detail"].asString();
				int itag = item["itag"].asInt();
				if (qLabel.empty()) qLabel = "Quality " + (i + 1);
				if (qDetail.empty()) qDetail = qLabel;
				if (itag <= 0) itag = 200 - i;

				dictionary qd;
				qd["url"] = qUrl;
				qd["quality"] = qLabel;
				qd["qualityDetail"] = qDetail;
				qd["itag"] = itag;
				QualityList.insertLast(qd);
			}
		}
	}

	return playUrl;
}

bool PlaylistCheck(const string &in path) { return false; }
array<dictionary> PlaylistParse(const string &in path) {
	array<dictionary> r;
	return r;
}

string GetStatus() {
	switch (status) {
	case 2: return "Parsing live room...";
	case 3: return "Fetching stream URL & qualities...";
	default: return "";
	}
}
