# ADR 0026：检查点——系统 git 影子仓库、按轮快照、变更清单只列 Agent 的改动

- 状态：已采纳（2026-11-26）；第 1 期（扩展、变更清单、按文件撤销、撤销全部）已实现，消息上的“回到这里”（恢复 + 分叉会话）、过期清理后续实现；删除会话连带删除引用已实现
- 修订：技术方案第 15.3、15.4 节、附录 A；`packages/extensions/README.md`
- 相关：ADR 0025（子 Agent 不注册检查点，改动由父进程统一快照）

## 1. 背景

`primus-checkpoint` 一直是空壳。子 Agent 第 3 期要开放修改文件与命令类工具，前提是改动能撤销；
用户决定检查点只在父进程（ADR 0025），子 Agent 的改动由父进程统一快照。

## 2. 决定

1. **影子仓库用系统 git**（用户决定，2026-11-26）：每个工作区一个裸仓库
   `users/<SID>/checkpoints/<工作区路径 sha256 前 16 位>`，`GIT_WORK_TREE` 指向工作区，遵守工作区的 `.gitignore`，
   另在 `info/exclude` 排除 `node_modules/`、`target/`、`.venv/`、`__pycache__/`。git 程序取 `PRIMUS_GIT`，否则 PATH 上的 `git`。
   找不到 git 时检查点不可用（变更页说明原因），不影响对话与工具。
2. **会话隔离**：每个会话一个索引文件 `primus-index/<会话>`、一组引用 `refs/primus/<会话>/{base,head}`；
   同一工作区的多个会话共用对象库，互不改动对方的引用。
3. **只用底层命令**（add / write-tree / commit-tree / update-ref / diff-tree / ls-tree / cat-file），不触发钩子；
   命令行配置盖掉用户配置（`core.autocrlf=false`、`core.fsmonitor=false`、`gc.auto=0`、`commit.gpgsign=false` 等），
   去掉继承的 `GIT_*` 环境变量，`GIT_CONFIG_NOSYSTEM=1`。不改项目自己的 `.git`。
4. **快照时机**：每轮第一次会修改文件的工具调用（`write`、`edit`、`bash`、`powershell`、申请了这些工具的 `subagent`）
   被 guard 放行后、执行前建 **before** 快照（检查点，提交信息记会话 ID 与当前会话条目 ID）；同一轮其余调用等同一个快照。
   这一轮结束（`turn_end`，被停止时 `agent_end`）建 **after** 快照。本会话第一个 before 快照是 **base**。
5. **变更清单只列 Agent 的改动**：历轮 before→after 之间变了的文件（含命令与子 Agent 造成的改动）里，与 base 相比仍有差异的那些；
   用户在两轮之间自己改的文件不计入。会话重新打开时按提交链重建：先 `git log --first-parent` 列出最近 500 轮的提交（不带差异），
   再每 25 个 after 快照一批 `git log --no-walk --raw -z` 取回它们相对各自 before 的改动（不再每轮起一个 `diff-tree` 子进程；
   before 快照相对上一轮的差异——用户在两轮之间切分支等大改动——从不输出，每批输出只与这几轮 Agent 的改动量有关；
   某一批超过输出上限时对半拆开重取）。推送 `primus:changes`（文件、增删行数、检查点列表）。
   **`session_start` 不等 git**（2026-12-02 修订）：Core 在 RPC 模式下启动 / 切换会话时逐个 await 扩展的 `session_start`，
   这里若等找 git、`git add --all` 与重建清单，整个 RPC（含 `get_messages`）都被卡住，打开大工作区的历史会话会卡死。
   现在 `session_start` 立即返回，变更清单在后台算好再推送；之后的 `tool_call` / `turn_end` 等同一个初始化（`activeFor` 的 ready），
   git 操作仍经 store 的串行队列，before 快照不会被跳过；会话已切换或已有更新结果时丢弃迟到的后台结果。
6. **撤销**：`/primus-revert-file <路径>` 把文件恢复到 base（base 里没有的删除，连带删掉变空的上级目录）；
   `/primus-restore <检查点 | base>` 把 Agent 改过的文件恢复到某个检查点。只在 Agent 空闲时执行，只动变更清单里的文件，
   路径必须在工作区内。`/primus-change-diff <路径>` 推送 `primus:change-diff`（统一格式，最多 256 KB）。
   命令结果随下一次 `primus:changes` 的 `notice` 推回（前端没有通用通知区）。
7. **防止误伤**：工作区是磁盘根目录或用户主目录时不建快照；建快照（`git add -A`）超过 120 秒视为工作区太大，本会话不再建快照。
   子模块 / 内嵌仓库（gitlink）不追踪、不恢复。
8. **界面**：右栏分“变更”“预览”两页；变更页列出文件，可展开看修改、逐个撤销、撤销全部（都需确认，Agent 运行中不可用）。
   右栏全局唯一，当前标签的对话区把本会话的变更数据登记过去（`features/changes/changes-store.ts`）。

## 3. 后续

| 内容 | 说明 |
|---|---|
| 消息上的“回到这里” | 恢复到该条目的检查点 + 从该条目 `fork`，回滚前预览将恢复的文件 |
| 删除会话连带删除 | 已实现（子 Agent 第 4 期）：薄壳删除会话后删掉各影子仓库的 `refs/primus/<会话>/` 与 `primus-index/<会话>`，对象留给过期清理 |
| 不可达对象清理 | 已实现（2026-12 性能修复，薄壳 `maintenance.rs`）：见第 5 节 |
| 过期清理 | 超过保留天数（默认 30）的会话引用删除后 `git prune`（未实现；对象清理已由第 5 节覆盖） |

## 5. 对象清理（2026-12-02 修订）

扩展用 `gc.auto=0` 关掉了 git 的自动 gc（快照时不能被 gc 拖慢），此前没有任何地方回收对象，删除会话后对象也一直留着。
现在由薄壳在后台维护（扩展照旧不做 gc）：

- **删除会话后**：先记下有 `refs/primus/<会话>/` 的影子仓库，删掉引用与索引后，后台线程对这些仓库执行
  `git prune --expire=1.hour.ago`，不阻塞删除。
- **启动后**：约 1 分钟后，对每个影子仓库每天最多一次 `git gc --auto`（`gc.pruneExpire=1.hour.ago`；
  松散对象 > 6700 或包 > 50 才真正打包，否则立即返回）。仓库 10 分钟内有会话索引写入（正在用）时跳过，留到下次启动。
- **并发保护**：与各 Core 进程里扩展的快照没有共享锁，靠 git 的宽限期约定保证安全——1 小时远大于单次快照 120 秒的上限，
  扩展刚写入的对象、以及 `git add` 复用已有对象时刷新了时间的对象都不会被删；`gc` 自带 `gc.pid` 互斥，并关掉
  `pack-refs`、reflog 过期与 commit-graph（不和 `update-ref` 抢 `packed-refs.lock`）。仓库里有任何进行中的 `*.lock` 时本次跳过；
  同一仓库在本进程内同时只有一个维护任务，跨进程用 `primus-maintenance.lock`（创建失败即跳过，超过 1 小时视为残留接管）。
  git 进程以低于正常的优先级、无窗口运行，10 分钟超时。
- **会话索引引用已删对象的恢复**：`git prune` 只把引用与 reflog 当根，不认扩展的会话索引 `primus-index/<会话>`。
  变更清单、Diff 与恢复时写的树不进提交链，`git add` 之后快照失败也会留下暂存对象；这些不可达对象过了 1 小时宽限期
  会被删，而会话索引里 stat 没变的条目仍指着它们，下一次 `write-tree` 会报缺对象。扩展遇到 `write-tree` 失败（非超时）时
  按该会话的 head 快照（引用可达）`read-tree` 重建索引，再 `git add --all` 重新读取哈希每个文件后写一次：已跟踪、
  后来被 .gitignore 忽略的文件仍照常跟踪，个别读不了的文件保留 head 里的版本；还没有 head 时才清空索引从头暂存。
- **同一索引串行**：会话或工作区切走再切回（A→B→A）会新建 store，旧 store 的后台任务（启动时的变更清单）可能还在跑。
  扩展按会话索引文件共享串行队列，两个 store 不会同时操作同一个索引（`git add` 抢不到 `index.lock` 会被
  `--ignore-errors` 吞掉，write-tree 就会漏改动）。

## 4. 后果

- 依赖用户装有 Git；没有时检查点不可用，界面写明。
- 每轮有修改时多两次 `git add -A`，大工作区会慢；对象库按工作区共享，只存变化的内容。
- 只追踪工作区内的文件；工作区外的副作用（安装软件、网络请求）无法撤销，界面写明。
