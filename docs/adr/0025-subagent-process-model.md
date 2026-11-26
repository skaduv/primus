# ADR 0025：子 Agent 的进程模型——RPC 模式子 Core、子会话外置、只有 1 层

- 状态：已采纳（2026-11-25）；第 1 期（只读 / 联网子 Agent 全链路）、第 2 期（卡片、分组、完整过程只读查看、唇条）、第 3 期（修改文件与命令类工具、模式实时同步、确认框来源标签；检查点见 ADR 0026）、第 4 期（设置、`PRIMUS_SUBAGENT_SETTINGS`、删除会话连带删除；存储页清理区块待存储页基础设施）、第 5 期（用量统计，索引 schema v6）已实现
- 基于：`dev` 分支 98e25a3
- 修订：技术方案第 4.2 节（artifacts 目录）、第 14.1 节、附录 A；`packages/extensions/README.md`

## 1. 背景

技术方案第 14.1 节原定子 Agent 用 `cli.js --mode json --no-session` 拉起。实现前核对代码发现三个问题：

1. json / print 模式下 `hasUI` 为 false，`primus-guard` 遇到需要询问的调用一律拒绝（读取工作区以外的文件、联网之外的工具），
   “写入类工具需要用户确认”做不到。
2. `--no-session` 不留完整过程，“完整过程保存到 artifacts、卡片中可以查看”需要另造一套格式。
3. 子进程照常加载 `primus-bundle.js` 时，narrate / plan / web 会往子 Agent 的系统提示词里注入面向桌面时间线的内容，
   plan 还会推送 `primus:plan` / `primus:todo`；`--tools` 不含 `mcp__` 条目时 Core 会保留全部 MCP 工具，每个子进程都会把用户的 MCP 连一遍。

## 2. 决定

1. **子进程用 RPC 模式**：`node rpc-entry.js`（父 Core 的 `process.execPath` 与 `argv[1]`），由 `primus-subagent` 作为 RPC 客户端。
   子进程的 `extension_ui_request`（select / confirm / input）转到父会话的 `ctx.ui`，标题加“子 Agent · <名称>：”前缀，
   透传工具的 AbortSignal；editor 与父会话没有界面时立即回 `cancelled`；单向通知（notify、setStatus、setWidget 等）丢弃。
2. **完整过程 = 子会话 JSONL**：`--session users/<SID>/artifacts/subagents/<父会话 ID>/<toolCallId>.jsonl`，
   两段 ID 只留 `[A-Za-z0-9._-]`，启动前建好上级目录（Core 只建会话目录，不建 `--session` 的上级目录）。
   子会话不在 `core/sessions` 下，不进会话列表与搜索。
3. **子进程隔离**：环境变量 `PRIMUS_SUBAGENT=1`。`primus-bundle.js` 在子进程里只注册 `guard`、`auth`，分配了联网工具时再加 `web`；
   **不注册 `checkpoint`，检查点只由父进程统一管理**（用户决定，2026-11-25）；narrate、plan、preview、imagegen、context-stats、
   attach、continue、subagent 都不注册。启动参数一律带 `--no-mcp`，`--tools` 写工具全名。
4. **只有 1 层**：子进程里不注册 `subagent`。
5. **权限继承**：子进程的 guard 以父会话当前的权限模式（`PRIMUS_SUBAGENT_MODE`）与计划模式（`PRIMUS_SUBAGENT_PLAN`）启动；
   guard 经 `guard/mode.ts` 导出当前模式（与 `plan/gate.ts` 同样的模块级出口）。子进程里“始终允许”叫“本子任务内始终允许”，
   与它的实际生效范围一致。
6. **父进程对 `subagent` 的审批**（guard 的 `decideSubagent`）：只读 / 联网直接放行；计划模式下申请修改或命令类工具直接拒绝（不起进程）；
   申请修改文件不在启动前询问，由子进程的 guard 按实际操作逐次把关（避免双重确认）；只有每次询问模式下申请命令类工具时启动前确认一次。
7. **结束与结果**：以 `agent_settled` 为准（`agent_end` 可能带 `willRetry`，之后还有自动重试与压缩）；结论取事件流里最后一条
   assistant `message_end` 的文字，判错看它的 `stopReason` / `errorMessage`；结论超过 50 KB / 2000 行时截断。
8. **停止**：发 `abort`，收到 `agent_settled`（最多等 3 秒）后关 stdin，再等 2 秒仍未退出就结束整棵进程树
   （Windows `taskkill /T /F`）。子 Core 未设 BREAKAWAY，与父 Core 在同一个 Job Object 里，父 Core 被结束时一并回收。
9. **并发与防空转**：每个会话同时最多 3 个（设置可调低），多出的排队；单个子 Agent 时长上限 30 分钟、工具回合上限 50，
   超出时中止并把已有结论作为部分结果返回。子进程不计入 Core 进程上限（薄壳不监管它们）。
10. **模型**：参数 > 设置（`PRIMUS_SUBAGENT_SETTINGS` 指向的 `subagent.json`）> 主会话当前模型；`--model` 一律用
    `<渠道 ID>/<模型 ID>`，按父进程 `ctx.modelRegistry.getAvailable()` 精确匹配；与主会话同一模型时继承主会话的思考强度，否则用设置里的强度（默认 low）。
11. **进度数据**：`tool_execution_update` 推送 `SubagentDetails`（卡片与回放的唯一数据源，结束后随工具结果落盘）；
    `primus:subagents` 只给唇条显示本会话活跃的子 Agent。

## 3. 分期

| 期 | 内容 |
|---|---|
| 1（本 ADR 同 PR） | 协议类型、扩展核心（只读 / 联网全链路、隔离、生命周期、停止、并发、artifacts）、guard 的 `decideSubagent` 与模式出口 |
| 2 | 前端子 Agent 卡片、同轮分组、完整过程只读查看（薄壳 `subagent_transcript`）、唇条 |
| — | `primus-checkpoint`（单独 PR） |
| 3 | 修改文件与命令类工具、父会话模式变化实时同步到子进程（进入计划模式时中止写入型子 Agent）、确认框来源标签 |
| 4 | 设置（模型、强度、并发、时长、回合）、薄壳传 `PRIMUS_SUBAGENT_SETTINGS`、删除会话时连带删除子会话、存储页最小清理区块 |
| 5 | 用量统计（会话索引 schema v6：sessions 加 `kind`、`parent_session_id`，列表 / 搜索只看 `main`） |

## 4. 后果

- 不改 `agent-core/`：只用 Core 公开的 RPC 协议与扩展 API。
- 每个子 Agent 一个 Node 进程（约 150–250 MB）；4 个活跃会话 × 3 个子 Agent 时内存峰值约 2–3 GB，设置与文档写明并发上限按会话计。
- 检查点只在父进程：`subagent` 调用申请了修改或命令工具时，父进程的 primus-checkpoint 在它执行前建检查点、这一轮结束时建快照，子 Agent 的改动随之进入变更清单（ADR 0026）。几个写入型子 Agent 并行改同一批文件时可能互相覆盖，工具说明要求模型避免。
