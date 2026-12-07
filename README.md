# HDS-Interlude Neo 2.2.0

> **修改声明 · 2026-11-30 公开源码快照**
>
> HDS-Interlude Neo 是对 MomoiCore 原版 HDS-Interlude（幕间系统）的修改版本。Neo 将 Koishi 叙事插件、原生 HTTP/WebSocket 网关、共享协议与 Vue 3 / Tauri 2 客户端放在同一个工作区。本次公开快照清理了个人资料、部署配置、测试样例和素材，调整了构建路径与本地连接默认值。

- [HDS-Interlude 原版（Gitee）](https://gitee.com/MomoiCore/HDS-Interlude)
- [HDS-Interlude 官方镜像（GitHub）](https://github.com/ISEKAI-MomoiCore/HDS-Interlude)
- [HDS-Interlude Typ0 桌面宿主（GitHub）](https://github.com/ISEKAI-MomoiCore/HDS-Interlude-Typ0)
- [HDS-Interlude Neo（GitHub）](https://github.com/GEch1r/HDS-Interlude-Neo)

原版项目及其贡献者保有原有署名。Neo 根据原版 [GNU AGPL 3.0](LICENSE) 分发。Android Gradle Wrapper 另附 [Apache 2.0 许可证](apps/client/src-tauri/gen/android/gradle/wrapper/LICENSE-APACHE-2.0)，原有脚本版权与许可证声明保留在源文件中。

## 从源码运行

在任意位置克隆后，从仓库根目录运行以下命令。需要 Node.js 24 和 pnpm 10（锁文件使用 pnpm 10.21.0）。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm dev:host
```

打开 Koishi Console（http://127.0.0.1:5140），在 HDSI 配置中心填写自己的模型连接与故事档案。网关状态为 http://127.0.0.1:5140/hdsi-gateway/status。另开终端，从仓库根目录运行：

```sh
pnpm dev:client
```

打开 http://localhost:1420。客户端首次启动时使用本机服务地址和 `/hdsi-gateway`。在客户端连接设置中填写自己的用户资料。SQLite 数据写入 `apps/koishi-host/data/`。

## 手机通过局域网连接

开发宿主和发行模板默认绑定 `127.0.0.1`，供同一台设备试用。需要手机访问时，编辑自己的 Koishi 配置：

1. 将服务插件的 `host` 改为电脑的局域网 IP，或在明确需要监听所有网络接口时使用 `0.0.0.0`。
2. 在 HDSI 插件的 `nativeGateway` 中设置 `authToken`（自行生成的长随机令牌）、`allowAnonymous: false`，并在 `users` 中添加至少一个带有 `userId` 的启用账号。网关只在配置了启用账号时检查用户白名单。
3. 在手机原生客户端填入服务器地址、相同的用户 ID 和令牌。网关令牌仅用于客户端网关。Koishi Console 需要独立的访问控制。HTTP/WS 地址仅用于可信局域网，跨网络连接使用 HTTPS/WSS。

## 原生客户端与验证

按 [Tauri 2 环境要求](https://v2.tauri.app/start/prerequisites/) 配置 Rust 和目标平台工具链。在仓库根目录先运行 `pnpm build:protocol`，再运行下列命令。

```sh
pnpm tauri:dev
pnpm tauri:build
pnpm typecheck
pnpm test:plugin
```

当前桌面安装包目标为 Windows NSIS。构建 Android 时，配置 JDK、Android SDK 36、NDK 和 Rust 的 Android 目标，再运行 `pnpm --filter @hdsi/client tauri android build`。应用图标的生成源为 `scripts/generate-client-icons.mjs`，可用 Node.js 24 重新生成。

可选 Windows 发布打包的工具链和产物说明见 [部署与使用指南](scripts/release/README-部署与使用指南.md)。插件结构和配置说明见 [Koishi 插件文档](packages/server-plugin/README.md)。
