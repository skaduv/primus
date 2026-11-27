# ADR 0027：第一方远程 SSH 扩展（`primus-ssh`）

- 状态：已实现（2026-11-26）
- 关联：技术方案第 9.4 节（密钥保险库）、第 17.4 节（权限审批）、第 18 章（高级设置）、附录 A（第一方扩展）、附录 B（薄壳命令）

## 背景

设置页「高级 → SSH 远程连接」已有服务器列表管理与表单校验，但此前点击「登录」仅展示占位提示，未接入真实的远程认证与执行能力。用户希望以第一方扩展的方式把远程 SSH 能力接入 Agent Core，并尽可能复用现有底座（`settings.json`、`vault` DPAPI 保险库、`primus-guard` 权限审批与设置页表单），不改动 `agent-core/`。

## 决策

### 1. 第一方扩展（独立 SSH 工具组），不改 `agent-core/`

在 `packages/extensions/src/ssh/` 实现 `primus-ssh` 并打入 `primus-bundle.js`，注册四个独立工具（本地工作区与多台远程服务器可同时并用）：
- `ssh_exec`：在远程服务器执行 Shell 命令（可选 `cwd`、`timeout`，支持中止信号，输出截断至 64 KiB）；
- `ssh_read`：经 SFTP 读取文本文件（上限 1 MiB，拒绝含 NUL 字节的二进制文件，支持按行分页）；
- `ssh_write`：经 SFTP 写入 UTF-8 文本文件（上限 2 MiB，可选自动创建父目录）；
- `ssh_ls`：经 SFTP 列出目录内容（最多 200 项，目录优先排序）。

在 `before_agent_start` 中复用 `users/<SID>/app/settings.json`（经薄壳环境变量 `PRIMUS_APP_SETTINGS` 传入）：仅当 `advancedEnabled === true` 且至少配置了一台合法服务器时激活上述 4 个工具并注入 `<ssh>` 系统提示词小节；未开启或未配置时从活动工具与 `selectedTools` 中移除，对不使用 SSH 的用户零上下文开销。子 Agent 进程不注册 `primus-ssh`。

### 2. 纯 JS `ssh2` 传输 + 复用 `primus-bundle.js --ssh-probe`

- 选用精确锁定的 `ssh2@1.17.0`，在 `packages/extensions/build.mjs` 中把两个可选原生模块（`cpu-features`、`sshcrypto.node`）替换为抛错桩，使其始终走 Node 24 内置 `node:crypto`，Windows x64 / ARM64 零原生 C++ 编译依赖且导入图零未解析项（`pnpm-workspace.yaml` 将两者 `allowBuilds` 设为 `false`）。
- 支持连接池复用（按服务器 ID 复用 TCP/SSH 与 SFTP 通道，5 分钟空闲回收、15 秒 keepalive、断线按需重连且绝不重放进行中的命令）。
- 薄壳不引入 Rust SSH crate：设置页点击「测试并登录」时，薄壳 `ssh_connect` 命令通过 `Supervisor::run_ssh_probe` 拉起内置 `node.exe <primus-bundle.js> --ssh-probe`，请求体（含可选密码）仅通过 stdin 传入，绝不出现在命令行参数、环境变量或日志中。

### 3. 安全与认证：DPAPI 保险库 + TOFU 指纹 + `primus-guard`

- **密码存储**：复用薄壳 `vault.rs`（DPAPI），将 `--secret` 白名单扩展至 `ssh:<服务器 ID>`（仅允许 `[a-z0-9-]{1,48}`）。设置页密码认证成功后密文存入 `users/<SID>/vault/secrets.bin`；Core 扩展按需通过 `Primus.exe --secret ssh:<id>` 在作业内读取并仅保留在进程内存中。删除服务器或点击「清除已存密码」时调用 `ssh_clear_secret` 移除密文。留空密码时自动尝试系统 SSH Agent（Windows `\\.\pipe\openssh-ssh-agent` / Unix `SSH_AUTH_SOCK`）与本机默认私钥（`~/.ssh/id_ed25519`、`id_ecdsa`、`id_rsa`）。
- **主机指纹校验（TOFU）**：已信任公钥的 SHA-256 指纹原子保存在 `users/<SID>/app/ssh-known-hosts.json`（位于 `<安装目录>/data`，符合约束 C2）。首次连接或主机指纹变更时拒绝连接，设置页展示算法与 SHA-256 指纹由用户核对后点击「信任指纹并连接」。
- **工具审批**：全部 4 个工具经 `primus-guard` 把关：`ask` / `edit` 模式均需确认；审批键按 `工具 + 服务器 + 路径/命令` 隔离；计划模式禁止 `ssh_write` 与修改类 `ssh_exec`，只读远程操作仍需单次确认且不提供“始终允许”。

## 新增薄壳命令（附录 B）

- `ssh_connect`：测试连通性与认证、处理 TOFU 指纹并在密码登录成功时写入保险库；
- `ssh_credential_status`：批量查询服务器是否已保存密码（只返回布尔值）；
- `ssh_clear_secret`：清除保险库中指定服务器的已存密码。
