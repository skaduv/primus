# ADR 0031：消息渠道插件宿主与微信（ClawBot）插件

- 状态：已实现（2026-12-03）
- 关联：ADR 0024（能力市场）、ADR 0030（定时任务）、技术方案第 4.2、5.1、5.5、13.6、17 章、附录 B

## 背景

用户希望在能力市场的「插件」页一键安装微信官方 ClawBot 插件（后端接入 `https://ilinkai.weixin.qq.com`，iLink 协议），扫码绑定个人微信号后，即可直接通过手机微信与本机乾元收发文字和图片对话。

现有 M3 市场插件只能往 Core `settings.json` 的 `packages` 写入本地路径，或登记远程 HTTP MCP 连接器（OAuth / API Key），无法直接承载需要全局单实例长轮询与二维码扫码认证的 IM 通道：
- 若做成 Core 扩展：多会话标签会并发拉起多个长轮询抢游标；无打开会话或缩进托盘时无 Core 进程，微信即断线。
- 若把微信协议硬编码进 Rust 薄壳：违背薄壳不做业务的边界，且微信 iLink 协议仍在持续演进，写死在薄壳内无法通过插件市场独立升级。

## 决定

### 1. 通用「渠道插件」声明（`channel`）与市场格式

在能力市场 `primus-market` format 1 的插件版本中新增可选的 `channel` 声明（与远程 `mcp` 互斥）：

```yaml
channel:
  runtime: node
  entry: channel/index.js
  auth: qr
```

- 生成器（`scripts/build-market.mjs`）与薄壳（`market/plugin.rs`、`market/install.rs`）允许插件包包含 `channel/*.js` 自包含产物（仍禁止 `package.json` 与 `node_modules`，保持架构无关确定性 ZIP 与 SHA-256 校验）。
- 协议校验函数 `pluginChannel` / `pluginChannelContract` 放进 `@primus/protocol`，生成器与前端共用；老版本客户端通过 `engines.primus` 识别兼容下限。

### 2. 薄壳通用渠道宿主（`channels.rs`）

薄壳完全不理解微信协议，只提供通用托管：
- **子进程监管**：用内置 `node.exe` 拉起 `channel/index.js`，清除与 Core 相同的 Node 注入 / 调试 / 证书劫持环境变量（`SANITIZED_NODE_ENV_VARS`，ADR 0028）及宿主内部变量，按 ADR 0015 传入系统代理（`HTTP(S)_PROXY` / `NO_PROXY`），放入独立作业对象 `Job::new_channel()`（前缀 `Local\Primus-Channel-`，同样 `KILL_ON_JOB_CLOSE`，但不匹配 `--secret` 的 `Local\Primus-Core-` 前缀，不授予模型保险库访问权限）。同一插件的拉起与断开由每插件一把操作锁串行化（停旧实例 → 拉起 → 登记在同一把锁内），并发连接 / 自动恢复不会产生两个长轮询实例；失败只回滚本次实例。
- **数据目录（约束 C2）**：通过 `PRIMUS_CHANNEL_DATA_DIR` 传入 `<用户根>\app\channels\<名>\`，插件的凭据、游标与临时图片只落该目录，绝不写入用户主目录；每次拉起前清空 `media/`，处理线程退出时删除未处理消息的图片。`conversationId` → 会话文件的映射由宿主保存在插件读写不到的 `<用户根>\app\channel-sessions\<名>.json`，读写时都校验会话文件位于 Core 会话目录内且为 `.jsonl`（`Sessions::open_inner` 同样校验），旧版插件目录里的 `session.json` 只带校验迁移一次。启动时清理没有对应已安装插件的渠道数据目录。
- **stdio JSONL 协议**（严格按 `\n` 切分）：
  - 薄壳 → 插件：`start` / `auth_start` / `auth_submit` / `typing` / `send_reply` / `stop` / `logout`
  - 插件 → 薄壳：`status`（`disconnected | connecting | qr | scanned | need_pin | connected | expired | error`）与 `inbound`（`conversationId`、`text`、`images`）
- **Core 会话桥接**：复用定时任务（ADR 0030）的无界面 Core 驱动模式（`Sessions::open_channel`），在闲聊目录以无人值守 `edit` 模式运行；支持文本与图片双向收发（入站图片经 `attachments::read_image` 解码缩放后进 `prompt.images`，出站采集 `generate_image` 生成的图片路径）；每轮结束后立即关闭 Core 释放名额与文件锁，会话文件进入会话列表，电脑端随时可打开查看或续聊；内置 `/new`（开新对话）与 `/stop`（中止当前回复）。Core 内部错误只写日志，回发到外部渠道的是通用提示。
- **托盘与生命周期**：有已连接的渠道插件时，关闭主窗口隐藏到托盘，托盘菜单显示连接数，退出前提示；插件停用 / 卸载 / 更新前先停止渠道子进程，卸载与断开时清理明文凭据（退出登录时给插件几秒自行注销再强杀；卸载后清理失败把警告返回前端）；重新启用或更新后恢复已保存凭据的连接。
- 新增薄壳命令：`channel_status`、`channel_connect`、`channel_auth_input`、`channel_disconnect`、`channel_watch`（返回订阅 ID，支持多订阅者）、`channel_unwatch`（均补齐 `mock/` 实现）。

### 3. 前端扫码面板

- 新增零依赖本地 ISO/IEC 18004 二维码生成器（`features/market/qr-code.ts`），直接以 SVG 渲染登录链接，不访问任何第三方二维码服务。
- 新增 `PluginChannelPanel` 嵌入插件详情抽屉与已安装卡片，展示扫码二维码、实时状态、风控验证码输入框（如触发）、断开按钮、ClawBot 开启前提及明文保存提示。

### 4. 微信官方 ClawBot 渠道插件（`scripts/market-plugins/weixin/`）

- 零第三方依赖单文件 `channel/index.js`，对接 `https://ilinkai.weixin.qq.com` 与媒体 CDN `https://novac2c.cdn.weixin.qq.com/c2c`：
  - 扫码登录（`get_bot_qrcode` / `get_qrcode_status`）、`getupdates` 长轮询与 `-14` 会话过期清理、`sendmessage`（`FINISH` 模式、Markdown 清理、2000 字分片、`context_token` 持久化）、`getconfig` / `sendtyping` 输入状态、AES-128-ECB 图片加解密收发。
  - **仅支持文本与图片**，其他消息类型不做处理（纯非文本/图片消息回复简短提示）。
  - **严格归属校验**：仅放行 `from_user_id === 扫码确认的 ilink_user_id`。
  - **明文本地凭据**（用户决定）：`bot_token` 等凭据明文保存在 `<用户根>\app\channels\weixin\credentials.json`，同步在 `primus-guard` 的 `deniedUnattended` 中硬禁止无人值守会话读取 `app/channels/` 目录，防提示词注入窃取凭据。
  - 兼容内置 Node 24：所有 `fetch` POST 请求不手动设置 `Content-Length`。

## 后续发布

将 `scripts/market-plugins/weixin/`（不含 `weixin.test.ts`）复制到发布仓 `skaduv/primus-releases/plugins/weixin/`，并升级发布仓 `.github/workflows/market.yml` 的 `MARKET_TOOLING_REF` 至包含本改动的提交即可自动上架官方插件市场。
