# PotPlayer LiveStream v3.1

一款基于 **Node.js 本地服务 + PotPlayer 插件 + Chrome/Edge 浏览器嗅探扩展** 的多平台直播与网页视频播放工具，让你用 **PotPlayer** 流畅观看各大直播平台与任意网页的 `M3U8` / `MP4` / `FLV` 视频流。

## 核心特性

- **多平台直播直看 + 多画质切换**：支持 B站、斗鱼、虎牙、抖音、Twitch、AcFun（主力 6 平台）及快手、YY、网易CC、花椒，支持在 PotPlayer 内直接切换清晰度与备用 CDN 线路。
- **真实房间信息与收藏开播提醒**：自动获取主播名、直播间标题、分区与封面；收藏主播后可在 PotPlayer「网址列表」直接查看谁正在直播。
- **本地透明代理（PotPlayer 免配代理）**：Twitch、海外视频站及 B站/AcFun 等带防盗链 `Referer` 的流均由本地 `3001` 服务自动转发与重写 `M3U8`（含加密密钥 `#EXT-X-KEY` 与子清晰度列表），PotPlayer 无需单独折腾代理和请求头。
- **Chrome / Edge 嗅探扩展**：像 IDM 一样自动捕获当前网页发出的 `.m3u8` / `.mp4` / `.flv` 媒体流（按体积从大到小排序、自动携带当前页 `Referer`/`Origin`/`Cookie`），一键拉起 PotPlayer 播放；在支持的直播间页面也可直接一键送进 PotPlayer。
- **B站扫码登录 & Cookie 管理**：内置 Web 端 / TV 端双通道二维码登录（默认 TV 端，兼容第三方或自签版 App），解锁原画/蓝光画质。
- **无黑框静默后台运行**：一键静默启动与开机自启开关，配置统一保存在项目目录 `config.json`。

---

## 支持平台一览

| 平台 | 支持链接示例 | 游客直看 | 多画质切换 | 说明 |
|---|---|---|---|---|
| **B站 (Bilibili)** | `https://live.bilibili.com/房间号`<br>`https://www.bilibili.com/video/BV...`<br>`https://b23.tv/...` | ✅ | ✅ | 建议扫码登录解锁原画/蓝光；自动走本地反代避免 403 |
| **斗鱼 (Douyu)** | `https://www.douyu.com/房间号` | ✅ | ✅ | 自动计算动态签名，支持多码率 FLV |
| **虎牙 (Huya)** | `https://www.huya.com/房间号` | ✅ | ✅ | 自动生成防盗链签名 + 多码率 + 备用 CDN 线路 |
| **抖音 (Douyin)** | `https://live.douyin.com/房间号`<br>`https://v.douyin.com/...` | ✅ | ✅ | 自动获取 `ttwid`，支持原画/蓝光/超清 |
| **Twitch** | `https://www.twitch.tv/频道名` | ✅ | ✅ | 自动走本地代理反代 HLS，PotPlayer 免配代理 |
| **AcFun** | `https://live.acfun.cn/live/房间号`<br>`https://www.acfun.cn/v/ac...` | ✅ | ✅ | 访客登录直播 + 点播 `m3u8/ts` 代理 |
| **其他直播平台** | 快手、YY、网易CC、花椒 | ✅ | 部分 | 快手部分房间需填浏览器 Cookie |
| **任意网页视频** | 含 `.m3u8` / `.mp4` / `.flv` 的网站 | ✅ | ✅ (Master M3U8) | 通过浏览器扩展嗅探或在控制台粘贴地址播放 |

---

## 环境要求

- **操作系统**：Windows 10 / 11
- **Node.js**：v18 及以上（推荐 LTS，可在命令行执行 `node -v` 检查）
- **播放器**：PotPlayer（默认自动检测 `C:\Program Files\DAUM\PotPlayer\PotPlayerMini64.exe`）
- **本地代理（可选）**：看 Twitch 或海外站时需要本机代理软件（默认 `http://127.0.0.1:10808`，可在控制台修改）

---

## 快速安装与换电脑部署

把整个 `PotPlayer-LiveStream` 文件夹带到新电脑后，按下面 4 步即可用起来：

### 1. 安装依赖（如果没拷 `node_modules`）
在项目根目录打开终端执行：
```bash
npm install
```
> 如果整个文件夹连同 `node_modules` 一起拷走了，可以跳过这一步。  
> ⚠️ 注意：如果分享给别人，记得先删除根目录的 `config.json`（里面保存了你的 B站 Cookie）。

### 2. 安装 PotPlayer 插件
双击运行 **`install.bat`**（会自动弹出管理员权限提示，点「是」即可）。

脚本会自动把以下两个插件复制到 PotPlayer 安装目录：
- `PotPlayer/PlayParse/MediaPlayParse - LiveStream.as` → 负责解析直播间、显示真实标题和画质列表
- `PotPlayer/UrlList/MediaUrlList - LiveStream.as` → 负责在 PotPlayer 网址列表展示收藏主播

> 安装完成后，**重启一次 PotPlayer** 使插件生效。

### 3. 启动本地后台服务
- **日常使用（推荐，无黑框）**：双击 **`start-silent.vbs`**
- **开机静默自启（开关）**：双击 **`toggle-startup.bat`**（再双击一次可取消自启）
- **查看实时日志 / 排错**：双击 **`start-server.bat`**
- **停止后台服务**：双击 **`stop-server.bat`**

服务运行在 `http://localhost:3001`，打开浏览器访问 **`http://localhost:3001/login`** 即可进入控制台。

### 4. 安装 Chrome / Edge 嗅探扩展（推荐）
1. 浏览器地址栏输入 `chrome://extensions`（Edge 输入 `edge://extensions`）。
2. 开启右上角 **「开发者模式」**。
3. 点击 **「加载已解压的扩展程序」**，选择项目里的 **`browser-extension`** 文件夹。
4. 点击浏览器右上角拼图图标，将 **「PotPlayer LiveStream 嗅探播放」** 固定到工具栏。

---

## 日常使用指南

### 方式一：浏览器扩展一键播放（最方便）
- **看支持的直播平台**：打开 B站/斗鱼/虎牙/抖音/Twitch/AcFun 直播页 → 点右上角扩展图标 → 点 **「▶ PotPlayer 播放（支持切画质）」** 或 **「⭐ 收藏」**。
- **看其他视频网站的 M3U8 / MP4**：在网页里点一下播放让视频开始加载 → 扩展图标出现绿色数字角标 → 点开扩展：
  - 海外站默认自动勾选 **「走本地代理」**，国内站默认直连（随时可手动勾选/取消）；
  - 列表默认 **`M3U8` 置顶**，同类型视频**按体积从大到小排在最上方**；
  - 点 **「▶ PotPlayer 播放」** 直接播放，或先点 **「选清晰度」** 选择分辨率后再播。

### 方式二：在 PotPlayer 里直接打开链接 & 切画质
1. 在 PotPlayer 中按 **`Ctrl + U`**，粘贴直播间网址（或直接把浏览器地址栏链接拖进 PotPlayer 窗口）。
2. **切换清晰度**：开始播放后，**右键画面 → 播放 → 视频/画质（或按快捷键 `Alt + V` / `F` 底部状态栏清晰度按钮）**，即可在原画 / 蓝光 / 超清 / 备用线路之间切换。

### 方式三：在 PotPlayer 里直接看收藏主播
1. 在控制台 `http://localhost:3001/login` 的 **「⭐ 我的收藏」**（或浏览器扩展里）添加常看的主播。
2. 在 PotPlayer 播放列表面板切换到 **「浏览器 / 网址列表」** → 选择 **LiveStream 收藏直播间**，即可按「正在直播 / 全部收藏 / 分平台」查看谁开播了，双击直接看。

### 方式四：Web 控制台 (`http://localhost:3001/login`)
- **⚡ 直播解析与播放**：粘贴直播间链接解析全部画质与线路，或在下方的 **「通用 M3U8 / 视频流代理播放」** 卡片中粘贴任意 `.m3u8`/`.mp4` 链接（可填 `Referer`、勾选走代理）一键拉起 PotPlayer。
- **⭐ 我的收藏**：管理收藏夹并手动刷新实时开播状态。
- **🔑 账号与 Cookie**：B站一键扫码登录（默认 TV 端通道，可切 Web 端），或手动填入各平台 Cookie。
- **⚙️ 代理与设置**：修改本地 HTTP 代理地址（默认 `http://127.0.0.1:10808`）、走代理的域名列表、PotPlayer 路径，以及平台解析模块热重载。

---

## 目录结构

```text
PotPlayer-LiveStream/
├── server.js                    # 本地 HTTP 服务入口与路由编排 (端口 3001)
├── login.html                   # Web 控制台界面
├── config.json                  # 本地配置文件（Cookie、代理、收藏夹，自动生成）
├── lib/
│   ├── http.js                  # 统一 HTTP 请求、代理连接缓存、多 CDN 竞速与 M3U8 重写
│   ├── config.js                # 配置文件读写、迁移与 PotPlayer 路径校验
│   ├── security.js              # 本机 Host/Origin/CORS 与上游 URL 安全校验
│   ├── mediaSession.js          # 通用媒体代理会话与 Master M3U8 画质解析
│   ├── biliAuth.js              # B站 Web/TV 双通道扫码登录
│   ├── favorites.js             # 收藏夹开播状态与 B站关注 SWR 缓存
│   └── logger.js                # 带自动裁剪的日志记录器
├── platforms/
│   ├── index.js                 # 平台模块加载、短链展开与路由
│   ├── bilibili.js              # B站直播 / 视频解析
│   ├── douyu.js                 # 斗鱼直播解析
│   ├── huya.js                  # 虎牙直播解析
│   ├── douyin.js                # 抖音直播解析
│   ├── twitch.js                # Twitch GQL + HLS 代理
│   ├── acfun.js                 # AcFun 直播 / 点播解析
│   └── kuaishou.js / yy.js / cc.js / huajiao.js
├── PotPlayer/
│   ├── PlayParse/MediaPlayParse - LiveStream.as   # PotPlayer 解析插件
│   └── UrlList/MediaUrlList - LiveStream.as       # PotPlayer 网址列表插件
├── browser-extension/           # Chrome / Edge 嗅探播放扩展 (Manifest V3)
│   ├── manifest.json
│   ├── background.js
│   ├── popup.html
│   ├── popup.js
│   └── icons/
├── test/                        # Node 内置自动化测试 (npm test)
├── install.bat                  # 一键安装 PotPlayer 插件（注册表自动识别 + 管理员提权）
├── start-silent.vbs             # 无黑框静默启动后台服务
├── start-server.bat             # 前台启动后台服务（带控制台日志）
├── stop-server.bat              # 停止 3001 端口后台服务
└── toggle-startup.bat           # 开启/关闭 Windows 开机静默自启
```

---

## 后端主要接口一览

| 接口 | 说明 |
|---|---|
| `GET /api/status` | 服务运行状态、版本、代理与各平台 Cookie 状态 |
| `POST /api/detect` | 自动识别直播间/视频 URL 并返回元数据与全部画质列表 |
| `POST /api/play-media` | 通用 M3U8/MP4/FLV 代理会话生成、Master M3U8 画质解析与 PotPlayer 拉起 |
| `GET / HEAD /api/m3u8/*` | M3U8 清单代理与重写（自动透传 `Referer`/`Origin`/`UA`/`Cookie` 与代理） |
| `GET / HEAD /api/proxy/*` | FLV / MP4 / TS / Key 流式反代（支持 `Range` 拖动进度条） |
| `GET /api/qr/bilibili` & `/poll` | B站扫码登录（支持 `mode=tv` 和 `mode=web`） |
| `GET / POST / DELETE /api/favorites` | 收藏夹增删查与实时开播检测 |
| `GET /api/urllist` | PotPlayer 网址列表数据源 |
| `POST /api/open-potplayer` | 从本地拉起 PotPlayer 播放指定地址 |

---

## 常见问题排查

1. **PotPlayer 播放 B站 提示「服务器已关闭或地址错误」或看不到画质菜单**
   - 确认已双击运行最新 `install.bat` 并**重启了 PotPlayer**。
   - 如果 PotPlayer 里还装了其他 B站插件（如 `MediaPlayParse - Bilibili.as`），按 `F5 → 扩展功能 → 媒体播放列表`，把 `LiveStream` 移到前面或取消勾选冲突的旧插件。
2. **B站扫码提示「签名错误」**
   - 在控制台点 B站「扫码登录」时，默认使用 **TV 端通道**即可避开该问题；如仍异常可点击弹窗下方按钮在 Web / TV 通道间切换。
3. **浏览器扩展在腾讯视频 / 爱奇艺 / 优酷只抓到几百 KB 的 MP4**
   - 这类国内长视频网站在网页端使用 MSE 私有分段协议（且常带加密/DRM），不会请求标准的 `.m3u8` 清单，几百 KB 的只是几秒钟的 fMP4 碎片。
   - 扩展适合**输出绿色 `M3U8` 标签**的站点（如海外视频站、各类影视/直播站）或**完整大体积 `MP4`/`FLV`** 视频。
4. **海外网站 / Twitch 播放卡顿或连不上**
   - 确认本机代理软件已启动，并检查控制台「⚙️ 代理与设置」中的代理端口（如 `http://127.0.0.1:10808`）是否与代理软件的 HTTP 端口一致。
   - 在浏览器扩展里确认已勾选 **「走本地代理」**。
5. **查看后端错误日志**
   - 打开项目根目录的 `server.log`，或先运行 `stop-server.bat` 再双击 `start-server.bat` 在黑框中直接查看实时日志。
