# @primus/extensions

第一方 Core 扩展（附录 A）。全部用 TypeScript 编写，esbuild 打成**一个**文件 `primus-bundle.js`，由 Core 以 `-e` 参数加载。只依赖 Core 的公开扩展 API。

| 模块 | Core 挂点 | 功能 | `primus:*` 数据 / 命令 |
|---|---|---|---|
| `guard` | `session_start`、`tool_call`、`tool_result`、`before_agent_start` | 权限模式（已实现）：计划模式下只读（压过三种模式，修改一律拒绝，命令按只读分类器放行 / 拒绝 / 询问）；每次询问 / 自动编辑按模式对修改文件、命令、联网与工作区外读取弹出确认（允许 / 本会话内始终允许 / 拒绝），受保护路径写入拒绝、读取确认；完全访问所有操作直接放行；协议白名单、受保护路径、外部内容标注待实现（`web` 的搜索与网页结果已自行标注） | `primus:mode`；`/primus-mode <模式>` |
| `auth` | 扩展加载时 `registerProvider` | 不经 shell 直接拉起 `Primus.exe --secret` 取模型令牌，覆盖到 `models.json` 中使用取令牌命令的供应商（技术方案第 9.4 节） | — |
| `checkpoint` | `session_start`、`tool_call`（write / edit / bash / powershell / 申请这些工具的 subagent）、`turn_end`、`agent_end` | 检查点（ADR 0026）：系统 git 影子仓库 `users/<SID>/checkpoints/<工作区hash>`，每轮第一次修改前建检查点、结束时建快照；变更清单只列 Agent 改过的文件（含命令与子 Agent 的改动）；按文件撤销、恢复到检查点。找不到 git 时不可用 | `primus:changes`、`primus:change-diff`；`/primus-restore <检查点\|base>`、`/primus-revert-file <路径>`、`/primus-change-diff <路径>` |
| `subagent` | 自定义工具 `subagent`（guard 单独判断：只读 / 联网放行，计划模式下申请修改或命令拒绝）；`session_shutdown` | 子 Agent（ADR 0025）：每次调用拉起一个 RPC 模式的子 Core（`--no-mcp`、默认只读工具、继承父会话权限模式），完整过程写到 `artifacts/subagents/<会话>/<toolCallId>.jsonl`，子进程的确认框转到父会话界面；以 `agent_settled` 结束，返回最后一条回答；每会话最多 3 个并发；超时 / 超过回合上限时返回部分结论。进度经 `tool_execution_update` 推 `SubagentDetails`。可申请 `edit`、`write` 与主会话启用的命令工具（父进程统一建检查点，ADR 0026）；父会话切换权限模式时同步到子进程，进入计划模式时停止写入型子 Agent；确认框标题前缀“子 Agent · <名称>：”由前端显示为来源标签 | `primus:subagents`（只给唇条） |
| `plan` | `session_start`、`session_compact`、`before_agent_start`、`agent_start`、`turn_end`、`agent_before_settle`（待办提醒）；自定义工具 `plan_submit`、`todo`、`ask_user`（只读约束由 `guard` 经 `plan/gate.ts` 执行） | 计划模式（只读调研 → 提交结构化计划 → 审批后执行）、待办、澄清提问 | `primus:plan`、`primus:todo`、`primus:ask`；`/primus-plan on\|off\|status\|approve <JSON>\|revise <JSON>\|answer <JSON>` |
| `narrate` | `before_agent_start` | 往系统提示词末尾追加“进度说明”：调用工具前、每个阶段结束时用一两句话说明在做什么，最后一条回复写总结（桌面端按“工作过程 + 总结”展示） | — |
| `preview` | 自定义工具 `preview`（只读、不联网，guard 不弹确认） | 在右栏打开文件或文件夹的预览；返回结构化状态 `shown` / `unsupported` / `not_found` / `denied` / `too_large` / `no_ui`（`@primus/protocol` 的 `PreviewToolDetails`） | `primus:preview` |
| `imagegen` | 自定义工具 `generate_image` | 对话内生成图片（ADR 0018） | — |
| `web` | 自定义工具 `web_search`、`web_fetch`（只读、联网，guard 任何模式放行）；`before_agent_start` | 联网搜索（内置 LangSearch，两把密钥轮流、故障切换）与读取网页（公网 http / https，HTML 转 Markdown，分段与页内查找）；按设置里的“联网”开关（`PRIMUS_WEB_SETTINGS`）每轮增减工具，打开时在系统提示词加当前日期（ADR 0020） | — |
| `memory` | 自定义工具 `memory`（`list` / `read` / `save` / `delete`，guard 任何模式放行）；`session_start`、`session_compact`、`tool_call`、`before_agent_start` | 跨会话记忆（ADR 0029）：每条一个 Markdown 文件，存 `users/<SID>/memory/global` 与 `memory/workspaces/<wsid>`（闲聊目录只有全局），路径只由扩展拼接并校验，写前脱敏；按设置里的“记忆”开关（`PRIMUS_MEMORY_SETTINGS`）每轮增减工具，打开时在系统提示词加 `<memory>` 索引（会话内冻结、压缩后重算） | — |
| `knowledge` | 自定义工具 `knowledge`（`list` / `search` / `read`，只读，guard 任何模式放行） | 连接 Primind（WeKnora）知识库服务检索知识库列表、文档与分块内容（按 `PRIMUS_KNOWLEDGE_BASE_URL` 与 `PRIMUS_KNOWLEDGE_AUTH` 请求头开关调用，返回文本转义尖括号并标记为外部来源） | — |

数据格式：`{ "v": 1, "type": "<主题>", "data": { ... } }`，通过 `ctx.ui.setWidget("primus:<主题>", [JSON])` 发送。

子 Agent 进程（`PRIMUS_SUBAGENT=1`）里 `primus-bundle.js` 只注册 `guard`、`auth`，分配了联网工具时再加 `web`（不加载 `memory`）；检查点只由父进程统一管理（ADR 0025）。
