# HDSI Neo v2.2.1 部署与使用指南

## 从源码打包（Windows x64）

准备 Node.js 24、pnpm 10、Tauri 的 Windows 构建工具链、Android SDK Build-Tools 36.0.0 及自行签名的 arm64 Android APK。在仓库根目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-release.ps1 -AndroidApk '<APK 路径>' -NodeLicense '<Node.js 发行版 LICENSE 路径>'
```

使用 `-OutputDirectory` 指定输出目录，默认为仓库根目录的 `release/`。可用 `HDSI_DEV_TOOLS` 指定缓存目录，默认使用 `.dev-tools/`。应将 `ANDROID_HOME` 指向自己的 SDK。

## 分发包内容

| 目录 | 文件 | 用途 |
| --- | --- | --- |
| `1-Server (服务端分发包)` | `HDSI-Neo-Koishi-Server-v2.2.1-win-x64.zip` | Windows x64 独立服务端，含 Node.js、npm、Koishi 和运行依赖 |
| 同上 | `koishi-plugin-hds-interlude-2.2.1.tgz` | 安装到已有的 Koishi 实例 |
| 同上 | `hdsi-protocol-2.2.1.tgz` | SDK、协议开发和插件 TypeScript 声明的依赖 |
| `2-Windows Client (Windows桌面客户端)` | `HDSI-Interlude-Setup-2.2.1-x64.exe` | Windows x64 安装版 |
| 同上 | `HDSI-Interlude-Portable-2.2.1-x64.exe` | Windows x64 便携版 |
| `3-Android Client (安卓客户端)` | `HDSI-Interlude-2.2.1-arm64-v8a.apk` | Android 7.0 或更新版本的 ARM64 安装包 |

`SHA256SUMS.txt` 每行依次列出 SHA-256、字节数和相对路径。Windows 可运行 `Get-FileHash -Algorithm SHA256 -LiteralPath '文件路径'` 核对。

## 安装服务端

### 使用独立服务器

1. 将 ZIP 完整解压到可写的短路径，例如 `D:\HDSI-Neo-Server`。系统需安装 Microsoft Edge 或 Google Chrome，供已启用的 Puppeteer 使用。
2. 双击 `start-server.bat`。也可在解压目录运行 `powershell -ExecutionPolicy Bypass -File .\start-server.ps1`。窗口保持打开即可运行，按 `Ctrl+C` 停止服务。
3. 打开 Koishi Console `http://127.0.0.1:5140`。访问 `http://127.0.0.1:5140/hdsi-gateway/status` 检查 `ok` 是否为 `true`。
4. SQLite 数据库位于 `data/koishi.db`。升级前先停止服务并备份 `data/` 和 `koishi.yml`。默认启动 Console、Market、Puppeteer、SQLite 和 HDS Interlude。

### 安装到现有 Koishi

1. 停止 Koishi，将两个 `.tgz` 放到 Koishi 项目目录。在该目录运行 `npm install ./koishi-plugin-hds-interlude-2.2.1.tgz`。使用 pnpm 管理该实例时运行 `pnpm add ./koishi-plugin-hds-interlude-2.2.1.tgz`。
2. 运行时依赖由包管理器安装。若你的项目还要读取插件导出的 TypeScript 声明或使用协议 SDK，再安装 `npm install ./hdsi-protocol-2.2.1.tgz`，或执行对应的 `pnpm add`。
3. 启动 Koishi，在插件配置中添加并启用 `hds-interlude`。确认 Koishi 已配置 HTTP 服务、Console 和数据库。将插件的 `nativeGateway.enabled` 设为 `true`、`nativeGateway.path` 设为 `/hdsi-gateway`，并保存。局域网客户端需要 Koishi 监听局域网接口，例如 `0.0.0.0`；请允许 Windows 防火墙在专用网络上开放所用端口。

随包配置默认只监听 `127.0.0.1`。启用局域网连接时，将服务绑定到需要的网络接口，将 `nativeGateway.allowAnonymous` 设为 `false`，指定 `authToken` 并添加至少一个启用的 `users` 条目。手机需使用对应的用户 ID 和令牌。Koishi Console 需要独立的访问控制。

## 配置工作台与环境观察

在 Koishi Console 的 **HDS Interlude** 工作台打开 **剧本时间线**（`/hdsi/timeline`），即可浏览完整叙事剧本、筛选与搜索条目、导出 Markdown。测试时，可在最新优先的第一页开启每 5 秒自动刷新。上述操作可直接在页面完成，无需运行 `interlude.timeline` 命令。

1. 进入 Koishi Console 左侧的 **HDS Interlude** 写作工作台。打开 **配置中心 → 模型中心**，新增模型服务连接，填写 API 地址、密钥和模型，给连接分配主叙事用途并保存。
2. 在 **配置中心 → 故事档案** 填写新故事的默认角色资料。已有故事在 **当前故事 → 故事设定** 修改主角名称、头像 URL 和个性签名。保存后，客户端会同步角色资料。
3. 如需共享环境，在 **配置中心 → 模型中心 → 图片理解** 为支持图片输入的模型启用 `vision` 用途并保存，再打开 **共享环境与观察** 启用观察。可先选择 **手动快照**，并按需启用共享环境叙事设定。随包默认关闭该功能，采集还需客户端授权。

## 连接 Windows 和 Android 客户端

1. Windows 可运行安装版或直接运行便携版。客户端需要 Microsoft Edge WebView2 Runtime。Android 将 APK 传到 ARM64 手机，打开文件安装。系统如询问，允许所用文件管理器安装此应用。覆盖安装要求与旧版本使用同一签名证书。
2. 打开客户端连接设置。与服务端同机时，**服务端地址** 填 `http://127.0.0.1:5140`。在同一局域网的手机或另一台电脑上，填 `http://<PC局域网IP>:5140`，例如 `http://192.168.1.10:5140`。**网关路径** 填 `/hdsi-gateway`。填写用户资料和服务器要求的令牌，保存并连接。
3. 在侧栏打开 **空间动态**（QZone 风格），查看或发布 HDSI 动态并进行点赞、评论。动态通过 HDSI 网关同步。
4. 在侧栏打开 **共享环境 · 单向窥视**，勾选 **启用单向环境共处**，选择画面来源，并按系统提示授权。可先用合成场景尝试。摄像头和屏幕来源取决于系统与 WebView 的授权支持。
5. 在 **实时预览与隐私遮罩** 中拖画遮住敏感区域，或添加预设遮罩。遮罩在客户端处理。可用 **临时暂停观察** 暂停采集，也可关闭该功能。选择 **手动快照** 后点击 **立即发送单张环境快照**，并查看发送回执。默认由下一轮叙事使用快照摘要。

也可在 **连接设置 → 扫码或粘贴配对码** 粘贴 Koishi 工作台生成的 `hdsi://pair?d=…` 配对码，一键填入连接资料并连接。支持扫码的 WebView 可以用摄像头扫描，也可以选择或拖入二维码截图。扫码不可用时可直接粘贴配对码。

连接失败时，先从客户端所在设备的浏览器访问 `http://<PC局域网IP>:5140/hdsi-gateway/status`，再检查 Wi-Fi 是否隔离设备、Windows 防火墙、网关路径和令牌。可连接但无回复时，在工作台检查主叙事模型配置与服务端日志。

## 聊天语音与表情

- 点击麦克风开始录音，查看计时与波形，再选择 **确认发送** 或 **丢弃**。Android 首次录音需要系统麦克风权限。点击语音气泡播放或暂停，播放新语音会暂停上一条。
- 在表情面板切换 **默认表情** 和 **我的表情**。服务端启用收藏后，可以上传图片，或在聊天图片与贴图的操作菜单中选择 **收藏表情**。点击收藏中的表情会立即发送贴图。

## 后台运行与通知

窗口失焦或切换至其他页面时，角色的新消息会增加会话未读。角色发布动态、点赞或评论时会更新动态未读，退到后台后可收到对应系统通知。打开对应会话或动态页并回到前台会清除未读。网络切换或唤醒后，客户端会检查连接并补同步最近的消息、动态和表情。

### Windows 托盘

- 点击顶部 **后台挂机** 可隐藏到系统托盘，网关连接与已启用的环境观察继续运行。点击 **最小化** 会将窗口收至任务栏。
- 默认关闭窗口也会隐藏到托盘。可在 **连接设置 → 后台运行与通知** 修改关闭行为和后台角色消息提醒。
- 后台通知显示发送者和预览，窗口标题和托盘提示显示未读数。点击系统通知打开消息或动态页面。左键点击托盘图标或选择 **打开主界面** 会恢复窗口并打开最近一次提醒对应的页面。选择 **彻底退出 HDSI** 会关闭客户端。

### Android 后台在线

- 在消息列表状态栏或右上角 **＋ → 后台运行与保活设置** 打开 **后台在线与消息保活**。默认开启 QQ 式前台保活。允许系统通知后，通知栏会显示常驻状态，后台收到角色消息或动态时会单独提醒。点击通知会直接打开私聊或空间动态，解锁回到应用后会立即检查连接。
- 点击 **立即退入后台挂机运行**，或在消息列表按 Android 返回键，客户端会移入后台。在会话、动态或弹窗内按返回键会先返回上一层。可在同一设置页申请省电白名单。
- Android 15 及更新版本对后台 `dataSync` 服务设有滚动 24 小时内累计 6 小时的额度，回到应用前台后会重置额度。系统停止服务、强行停止应用或从最近任务划掉应用后，需重新打开客户端以恢复连接。
