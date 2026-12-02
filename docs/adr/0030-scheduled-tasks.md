# ADR 0030：定时任务（一期）

- 状态：已实现（2026-12-02）
- 关联：技术方案第 4.4、5.2、5.5、17.4、18 章、附录 A、附录 B；ADR 0016（权限模式）、0023（通知）、0025（子 Agent）、0029（记忆）

## 背景

用户希望到点让 AI 自动做事（“每天早上 9 点总结昨天的提交”），既能在设置里管理，也能在对话里直接让 AI 建。
一期目标：**小而可用**——到点在指定工作区开一个新会话、发提示词、无人值守跑完，结果进会话列表并通知；不做开机自启、cron、worktree、运行中接管。

## 决定

### 1. 计时与执行都在薄壳

窗口隐藏到托盘时 WebView2 会冻结 `requestAnimationFrame` 并节流 JS 定时器（会话时间线靠 rAF 合批），前端既不能计时也不能可靠地驱动一轮运行。
因此 `scheduler.rs` 在后台线程每 15 秒检查一次，到点后薄壳自己开会话（`Sessions::open_scheduled`）：事件经一个由 Rust 接收的 `Channel`
（`Channel::new` 回调）送回调度器，只看 `response`、`agent_settled`、assistant 的 `message_end` 与扩展对话框这几类记录（第 5.1 节“只解析少量字段”）。
流程：设模型（任务指定时）→ `set_session_name`（“⏱ 任务名 · MM-DD HH:mm”）→ `prompt` → 等 `agent_settled`（最长 60 分钟，超时 `abort`）→
`get_state` 取会话文件 → 关闭会话 → 系统通知。运行中需要回答的扩展对话框（select / confirm / input / editor）一律回“取消”。
Core 不改（`agent-core/` 无改动）。

### 2. 最多执行一次，不抢用户会话

- 每个任务在 `state.json` 记最近一次已领取的触发时间（`lastDue`）。到点**先写 lastDue 再排队**：崩溃、时钟回拨都不会重跑同一次触发。
  基线取 lastDue 与任务最后修改时间的较晚者：重新启用、修改任务之前错过的不补。
- 错过的触发（关机、睡眠）只领取最近的一次，且只在 12 小时内运行；更早的只推进 lastDue。
- 同一时间只跑一个定时任务，其余排队；同一任务已在排队或运行时，新的触发记“跳过”；排队超过 30 分钟、或排队期间任务被修改（到点触发的）也跳过。
- 读不了任务目录或 `state.json` 时这一轮不领取任何触发（不当作“没有任务 / 没领取过”）。
- 拉起 Core 时只用空闲名额（`reserve` / `commit` 的 `is_busy` 恒为真），**不淘汰任何用户会话**；进程已满时本次记“出错：同时运行的内核已满”。
- 启动时把上次没跑完（queued / running）的运行记为“中断”，不重跑（避免副作用做两遍）。

### 3. 存储

`users/<SID>/app/schedules/`（不放 index.db：会话索引是可随时重建的派生数据）：

| 文件 | 写入方 | 内容 |
|---|---|---|
| `<id>.json` | 薄壳命令、primus-schedule（原子替换） | `v`、`id`（`t_` + 8 位小写字母数字）、`name`、`prompt`、`workspace`（空 = 闲聊目录）、`schedule`、`permissionMode`、`model`、`enabled`、`createdBy`、`createdAt`、`updatedAt` |
| `state.json` | 薄壳 | `lastDue`：任务 id → 毫秒 |
| `runs.jsonl` | 薄壳追加（fsync） | 每次运行的状态变化一行（`runId`、`scheduleId`、`due`、`state`、`at`、`sessionFile`、`summary`），同一 runId 取最后一行；残行忽略；超过 500 行压缩到最近 300 次 |
| `<id>.trigger` | 薄壳命令、primus-schedule | 请求立即运行一次，薄壳读到即删除 |

计划：`once{at}`（绝对时间，跑过后不再触发）、`daily{time, weekdays}`（本地墙上时间，`weekdays` 1–7、空为每天；夏令时跳过的时刻按跳过时长顺延、重复的时刻取第一次）、
`interval{minutes}`（15 分钟到 7 天，从创建时间起算整倍数，不漂移）。本地时间用 `chrono`（已是间接依赖，直接依赖锁 `=0.4.45`、只开 `clock`、`std`）。
目录与文件一律拒绝符号链接与目录联接（Windows 检查 reparse point）；加载时按同一规则校验，不合法的任务跳过。最多 50 个任务。
修改已有任务（设置页改内容或启停、AI 工具 update）先读出、改好，写回前再读一次，与读出时不完全相同（别处改过或已删除）就不写并报冲突。
比较与写入之间不加跨进程锁：设置页与 AI 工具在同一瞬间改同一个任务的窗口极小，锁文件的过期与归属问题反而更容易出错。
任务文件暂时读不了（但仍存在）时不当作已删除：保留领取记录，排队中的运行放到队尾稍后重试（仍受 30 分钟期限约束）。

### 4. 无人值守的权限边界

- 默认权限：完全访问。界面上新建或改成完全访问、或修改完全访问任务的提示词 / 工作区时，须勾选“我了解”；AI 用工具做同样的事时，工具内用 `ctx.ui.confirm` 请用户确认，没有界面就拒绝。
- 会话进程带 `PRIMUS_SCHEDULED=1` 与 `PRIMUS_SCHEDULED_MODE`（子 Agent 的环境由父进程复制，两者一并继承）：`primus-guard` 以该模式启动，并**叠加硬限制**——
  写受保护路径（`.env*`、`.git`、`~/.ssh`、数据根名为 `data` 时的整个 App 数据目录），以及不论数据根叫什么都拦的 App 配置目录 `users/<SID>/app`（含定时任务目录本身）
  与 Core 用户目录 `users/<SID>/core`；读 `~/.ssh`（含生图参考图）；强制推送、下载后执行、命令里提到受保护路径，一律拒绝；本该询问的操作直接拒绝、不弹框。
  闲聊目录 `users/<SID>/chat` 是闲聊任务的工作区，开发环境（`.dev-data`）下照常可写。无人值守只会比交互时更严。
- 定时运行的会话不注册 `primus-plan`（计划模式、`ask_user` 需要用户在场）与 `primus-schedule`（任务不能自己生出任务）。
- 工作区按 `workspaces.json` 判定信任（同 `session_open`）：未信任时照常运行，只是不加载项目级扩展、技能与 MCP；工作区不存在时记“出错”。

### 5. AI 工具 `schedule`（第一方扩展 `primus-schedule`）

动作 `list` / `create` / `update` / `delete` / `run_now` / `runs`，经 `PRIMUS_SCHEDULES_DIR` 直接读写任务文件（id 由扩展生成、路径由扩展拼接、lstat 拒绝链接、原子写），
`run_now` 写触发文件，运行记录只读。`create` 不填工作区时用当前工作区（闲聊目录下为空）。`primus-guard` 对它任何模式都放行（完全访问由工具自己确认）。

### 6. 界面、通知与托盘

- 设置 → 定时任务：列表（频率、下次运行、上次结果、AI 创建标记、启用开关、立即运行 / 停止、运行记录、编辑、删除）与编辑表单；任务或运行变化时经 `schedule_watch` 刷新。
- 通知（ADR 0023 的职责扩展）：定时运行结束的通知由**薄壳直接发**（前端可能冻结或未加载），遵守“任务完成”设置（“从不”不发，另两档都发，定时运行没人在看）；
  Toast 的 tag 最长 64 字符，用 `schedule:<runId>`，点击后前端按运行记录打开会话。
- 托盘：有启用的定时任务时关闭窗口留在托盘，提示文字与菜单第一行显示“N 个定时任务已启用”；“退出”前询问，说明退出后到点不会运行。
- 新增薄壳命令：`schedule_list` / `schedule_save` / `schedule_delete` / `schedule_set_enabled` / `schedule_run_now` / `schedule_stop` / `schedule_runs` / `schedule_watch`。

## 后果

- 应用须在运行（可在托盘中）才会执行；开机自启留到二期。
- 运行中的定时会话由薄壳占着会话文件，用户这时打开它会得到“会话正在使用”；运行结束后就是普通会话，可继续对话。运行中只能在设置里“停止”。
- 一个任务一次最多跑 60 分钟；同时只跑一个定时任务。
- 二期候选：开机自启、cron、运行中接管与回答提问、排队与重试策略、worktree 隔离、结果收件箱。
