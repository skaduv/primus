# ADR 0024：能力市场——技能、MCP 与插件的浏览与一键安装

- 状态：提议（2026-11-22，第 2 版：按用户决定改为“源码仓三目录 + 用户根目录三目录”、只校验 SHA-256、密钥明文本地、连接器并入插件）；
  **M1（技能市场）已实现**（2026-11-22，见第 13 节，PR #91 已合并到 `main`）；**M2（MCP）已实现**（2026-11-22，见第 14 节，
  PR #92 已合并到 `main`）；**M3：独立插件安装与启停、远端 OAuth / API Key 连接已实现**（2026-11-24，见第 15、16 节；尚未上架插件）。
  能力中心不做任何工作区与信任相关的操作（第 2 节第 6 条）
- 基于：`dev` 分支 5af0638（设置中心八分组之后）
- 修订（采纳后）：技术方案第 4.2 节（数据目录）、第 13 章、第 16 章、第 17 章、第 18 章、第 22.3 节（发布）、附录 A、附录 B；
  ADR 0017“不做市场”一条作废；AGENTS.md 第 2.5 节增加“市场条目的环境变量明文保存”的例外说明

## 1. 背景与目标

- 能力中心（ADR 0017）能从 GitHub 链接 / zip / 本地文件夹装技能、手工编辑 `mcp.json`，前提是用户自己找到链接或配置，大多数用户过不了这一步。
- 设置·能力中心已有“插件”“连接器”两个占位页签。
- 目标：用户打开“能力中心 → 市场”，**浏览、搜索、点安装**即可，不需要链接、Git、npm，也不手写 JSON；Agent 在对话中缺能力时可以推荐，由用户点确认安装。

## 2. 用户决定（2026-11-22）

1. **三类、三个目录**：市场只有 **技能（skills）**、**MCP（mcp）**、**插件（plugins）** 三类；原“连接器”并入插件，统一叫插件。
2. **源码仓根目录**放三个目录，内容是官方市场的全部条目（官方源清单）；**用户根目录**放三个同名目录，内容是用户全局已安装的条目。
3. **官方源**为源码仓 `https://github.com/skaduv/primus`，构建产物**同步发布**到 `https://github.com/skaduv/primus-releases`（客户端只读公开仓，与自动更新同一模式，ADR 0009）。
4. 官方源下载的包**不做签名等二次校验**，只校验下载包的 **SHA-256**。
5. 用户填写的密钥、环境变量**不加密，直接明文保存在本地**。
6. （2026-11-22 补充）**能力中心（市场、技能、MCP、插件全部页签）不做任何工作区或信任相关的操作**：没有工作区选择、
   项目级安装，没有“信任此工作区 / 来源”的开关或提示，安装也不以“信任确认”的形式出现。能力中心装的一切都是全局的，
   进 `<用户根>`（技能另有 Core 用户目录）。工作区信任只在打开工作区时由对话页单独确认（技术方案第 17.2 节），与能力中心无关。

## 3. 参考方案（摘要）

| 方案 | 借鉴 | 不照搬 |
|---|---|---|
| DeepSeek Harness 插件索引 | 单个静态 JSON 索引（`format: 1`）、多语言文本、分类 / 标签 / 排序键由索引声明、版本 + 兼容范围与“推荐版本”规则、索引由宿主进程拉取（限制重定向、限大小）、只读的市场搜索工具 | 默认不带任何源；按 npm / git 安装；安装前的来源 / 信任确认框（第 2 节第 6 条） |
| DSH Plugin Hub（社区） | 可解释的单一排序信号（新上架、最近更新、星标），不用黑箱综合分；对话内搜索 | 只复制安装命令 |
| Claude Code 插件市场 | 市场清单与条目自身清单分离、`<条目>@<市场>` 作为安装 ID、`archive` 来源 | Git 克隆分发 |
| 官方 MCP Registry | 作为维护者挑选上架 MCP 的参考来源 | 客户端直接读取 |

## 4. 目录约定

### 4.1 发布仓根目录（官方源清单）

```
primus-releases/             （skaduv/primus-releases）
├─ skills/
│  └─ <名>/                  一个技能：SKILL.md 及其引用的文件（与 Core 技能目录格式完全相同）
│     └─ market.yaml         市场元数据：标题、简介、分类、标签、图标、版本、兼容范围
├─ mcp/
│  └─ <名>/
│     ├─ market.yaml         元数据 + 服务器模板（传输方式、入口、需要用户填写的环境变量 / 请求头）
│     └─ server/             stdio 服务器源码或锁定的依赖清单（package.json + lock / requirements.txt）；远程服务器没有此目录
└─ plugins/
   └─ <名>/
      ├─ market.yaml         元数据；可声明 `mcp`（原“连接器”：一个托管 MCP + 认证方式）
      ├─ extensions/  skills/  prompts/  themes/   Core 包的约定目录（都可选）
      └─ mcp/                后续可选：插件自带的 MCP 服务器（当前 M3 不打包），结构同上
```

- 三个目录在发布仓根目录，构成官方资源的唯一上游；应用源码仓只保留生成器与测试。
- 目录名 `<名>` 即条目名，字母、数字、`-`、`_`（与 Core 的 MCP 服务器名规则一致），三类之间也不重名（安装 ID 唯一）。
- 上架 = 在发布仓对应目录加一个文件夹，通过 `dev → main` 的 PR；下架 = 删掉文件夹。

### 4.2 用户根目录（全局已安装）

```
<安装目录>\data\users\<SID>\       用户根目录（下称 <用户根>）
├─ skills\<名>\                    已安装技能 + install.json（版本、SHA-256、安装时间）
├─ mcp\<名>\                       已安装 MCP：运行文件 + install.json（版本、SHA-256、写入 mcp.json 的服务器名）
├─ plugins\<名>\                   已安装插件：Core 包内容 + install.json；自带 MCP 时运行文件在其 mcp\ 下
└─ app\market\                     市场缓存（index.json 与 ETag、assets\ 下的图标与 README）与 env.json（第 7.2 节）
```

为什么是 `data\users\<SID>\` 而不是 `<安装目录>` 本身：安装目录在 Program Files、按机器安装，普通用户没有写权限（MSI 设置的 ACL），
且 AGENTS.md 约束 C2 要求 App 数据只写 `<安装目录>\data`；`users\<SID>` 又按 Windows 用户隔离（第 4.3 节），两个用户装的东西互不可见。
“全局”指相对项目级（`.primus/`、`.agents/`）而言，对当前 Windows 用户的所有工作区生效。开发模式下 `<用户根>` 为 `.dev-data/users/<SID>/`。

### 4.3 Core 如何加载用户根目录（不改 `agent-core/`）

| 目录 | 加载方式 |
|---|---|
| `skills\` | 薄壳生成 Core `settings.json` 时在 `skills` 数组里加入 `<用户根>\skills` 目录（Core 设置原生支持技能目录路径）；启停仍写 `-<技能文件路径>` 精确排除（ADR 0017） |
| `mcp\` | Core 只读 `mcp.json`：安装时把服务器条目写进用户级 `<agentDir>\mcp.json`（复用 `mcp_config_write`），`command` / `args` 指向 `<用户根>\mcp\<名>\` 里的运行文件 |
| `plugins\` | 每个已启用插件以本地路径加入 Core `settings.json` 的 `packages`；Core 按约定目录发现扩展、技能、提示模板、主题；插件自带的 MCP（后续支持）同上写进 `mcp.json` |

原有 `<agentDir>\skills` 与 `~/.agents/skills` 继续有效，技能页签照常列出；市场安装的条目一律进 `<用户根>` 下的三个目录，便于识别与卸载。

## 5. 索引格式（`primus-market` format 1）

由 `scripts/build-market.mjs` 从三个目录生成，用户不直接编辑。字段在 DSH `format 1` 的骨架上增加 `kind`、安装包与 MCP 模板。

```json
{
  "format": 1,
  "id": "official",
  "title": { "zh": "乾元官方市场", "en": "Primus Official" },
  "commit": "5af0638…",
  "generatedAt": 1795680000,
  "metadata": {
    "categories": { "office": { "title": { "zh": "办公" } }, "dev": { "title": { "zh": "开发" } } },
    "labels": { "featured": { "title": { "zh": "精选" } } }
  },
  "entries": [
    {
      "name": "amap",
      "kind": "mcp",
      "title": { "zh": "高德地图" },
      "description": { "zh": "地点搜索、路线规划与天气" },
      "icon": "icon-amap.svg",
      "readme": "readme-amap.md",
      "metadata": { "category": "office", "labels": ["featured"] },
      "versions": [
        {
          "version": "1.2.0",
          "publishTimestamp": 1795600000,
          "engines": { "primus": ">=0.9.0" },
          "package": { "file": "mcp-amap-1.2.0.zip", "size": 812345, "sha256": "…64 hex…" },
          "mcp": {
            "transport": "stdio",
            "runtime": "node",
            "entry": "server.js",
            "env": { "AMAP_KEY": { "required": true, "label": { "zh": "高德 Web 服务 Key" }, "helpUrl": "https://…" } },
            "exposure": "codemode"
          }
        }
      ]
    },
    {
      "name": "github",
      "kind": "plugin",
      "title": { "zh": "GitHub" },
      "versions": [
        {
          "version": "1.0.0",
          "publishTimestamp": 1795600000,
          "package": { "file": "plugin-github-1.0.0.zip", "size": 20480, "sha256": "…" },
          "mcp": { "transport": "http", "url": "https://…/mcp", "auth": "oauth" }
        }
      ]
    }
  ]
}
```

- `kind` ∈ `skill` / `mcp` / `plugin`。插件带 `mcp` 字段即原“连接器”：界面显示“连接 / 断开”。
- `package.file`、`icon`、`readme` 都是索引所在 Release 的**平铺附件名**（GitHub Release 的附件没有目录），相对索引解析；**每个版本都有安装包**（远程插件也有，至少含一个可加载的 Core 资源；连接声明在索引而非 ZIP 中）。
- 推荐版本 = 兼容当前 Primus 的最高非预发布版本（同 DSH）。
- `mcp.env` / `mcp.headers` 里需要用户填写的值只声明名字、标签与获取指引，不带值。
- 未知字段忽略、已知字段严格校验；校验库放 `packages/protocol`，生成器与前端共用。

## 6. 构建与发布：`skaduv/primus-releases`

- 发布仓 `.github/workflows/market.yml`：`main` 上 `skills/**`、`mcp/**`、`plugins/**` 有变化时运行（也可手动触发）。
  资源按触发提交检出；构建工具从 `skaduv/primus` 以完整提交 SHA 锁定，通过 `--root` 读取发布仓的资源。缺少任何一个资源目录时不发布。
  1. 校验：`market.yaml` 格式、名字唯一、版本只增不减；技能按 Core 规则解析 frontmatter（复用 `skill-frontmatter.ts` 的规则，Core 不加载的拒绝）；
     插件检查约定目录；密钥扫描（仓库里不得出现真实 Key）；单包 ≤ 256 MiB。
  2. 打包：技能、插件按目录打 zip；stdio MCP 在 Windows x64 / ARM64 运行器上用**与发布版相同的**内置 Node / Python 预装依赖
     （Node：esbuild 打成单文件或连同 `node_modules`；Python：`pip install --target`），打成按架构区分的 zip（`mcp-<名>-<版本>-<arch>.zip`）。
     内置 `node.exe` 没有 npm、也没有 `npx` / `uvx`，所以依赖必须在 CI 预装好。
  3. 冒烟：用 Core 命令行 `mcp list --json` 实测每个 MCP 能启动并列出工具；插件扩展能被 Core 加载。
  4. 生成 `index.json`（含每个包的 SHA-256）、平铺的图标附件 `icon-<名>.<svg|png>` 与 README 附件 `readme-<名>.md`。
     安装包是确定性 zip（stored、固定时间戳、按路径排序），同样的内容永远得到同样的 SHA-256，与 zlib 版本无关。
  5. 发布：只有发布作业给本仓 `GITHUB_TOKEN` `contents: write`，上传到固定 Release **`market`**（prerelease、不设 Latest），
     同名附件覆盖、不在清单中的旧附件删除。客户端索引地址固定为
     `https://github.com/skaduv/primus-releases/releases/download/market/index.json`（写在 `builtin.rs`，与 `FEED_BASE` 同处管理）。
- 已发布的版本号不复用：同名同版本的包内容变了（MCP 要求源码摘要 `sourceSha256`、架构集合与启动契约均未变，仅展示文案可微调），构建失败（避免已安装用户的 SHA-256 或架构清单对不上）。旧版本的包保留，供“安装旧版本”与回退。
- MCP 清单为空时不启动 Windows 冒烟作业；只要有 MCP 条目，相关架构冒烟必须通过才能发布。
- 国内访问 GitHub 慢或不通时没有镜像兜底，这是已知风险（第 11 节）。

## 7. 安装、校验与密钥

### 7.1 校验：只校验 SHA-256

- 索引通过 HTTPS 从 `primus-releases` 读取，不做签名验证。
- 安装包下载后核对 `size` 与 `sha256`，不一致即删除并报“安装包校验失败”，不安装。这是唯一的完整性检查。
- 解压沿用 `skill_archive.rs` 的安全规则（拒绝绝对路径、`..`、盘符、设备名、符号链接，校验 CRC），这是防路径穿越的必要检查，不属于“二次校验”。
  技能包 64 MiB，插件 / MCP 包 256 MiB、20,000 个条目。先解到 `tmp\market-stage\<编号>`，再整体改名到 `<用户根>\<类>\<名>`（同卷原子），失败清理。

### 7.2 密钥与环境变量：明文本地

- 用户在安装时的环境变量表单或“连接”时填写的 Key、Token、环境变量，**明文**写入：
  - 写进 `mcp.json` 对应服务器的 `env` / `headers`（与 Core 自己的 `mcp add`、ADR 0017 的现有做法一致）；
  - 同时记在 `<用户根>\app\market\env.json`（按条目名分组），升级、修复、重装时自动回填，用户不必再输一次。
- 文件只在 `users\<SID>\` 下，目录 ACL 仅当前用户与 SYSTEM 可读（第 4.3 节），这是唯一的保护。界面在填写处注明“保存在本机，未加密”。
- 不再需要第 1 版的 `--mcp-run` 启动器，也不需要改 Core 的 `!命令` 解析；`--secret` 的名字白名单不变。
- AGENTS.md 第 2.5 节“密钥绝不明文落盘”只约束模型渠道密钥与内置密钥；采纳后在该节加一句：市场条目（MCP / 插件）的环境变量与请求头按用户决定明文保存在 `users\<SID>\`。
- OAuth 型插件仍由 Core 的 `mcp login` 完成，令牌由 Core 写入 `mcp-auth.json`，界面不接触。

### 7.3 安装流程

| 类 | 步骤 |
|---|---|
| 技能 | 下载 → 校验 → 解压到 `<用户根>\skills\<名>` → 新会话生效 |
| MCP | 下载本架构的包 → 校验 → 解压到 `<用户根>\mcp\<名>` → 填写环境变量 → 前端生成服务器条目（`command` 为内置 `node.exe` / `python.exe` 的绝对路径，`args` 指向入口文件，`env` 为用户填写的值）→ `mcp_config_write`（版本冲突时重读后重试一次，仍失败则删除目录回滚）→ 自动 `mcp_list` 测试连接，结果显示在卡片上 |
| 插件 | 下载 → 校验 → 解压到 `<用户根>\plugins\<名>` → 加入 Core `packages`；有 `mcp` 时只在详情显示“连接”入口，连接操作才写 `mcp.json`（OAuth 调 `mcp_login`，API Key 弹表单写入 `headers`）。只上架源码仓里经过 PR 审查的插件（第 11 节），能力中心不另弹信任或风险确认 |

- MCP 更新：装新版本到暂存目录 → 校验 → 替换目录 → 改写 `mcp.json` 路径（用户手动改过的条目只换运行文件，配置改动先询问）→ 回填 `env.json`。失败停在旧版本。
- MCP 卸载：删目录、删 `mcp.json` 条目，并一并删除 `env.json` 中该条目的值。
- 启动对账（薄壳，只做文件层面）：`mcp.json` 中市场条目的 `node.exe` 路径与当前安装目录不一致时改写；目录被手动删掉的条目标“已损坏”，提供“修复 / 移除”。
- 永不写 `~/.agents/`（ADR 0022）；`mcp.json` 已有同名手写服务器时安装前提示改名或替换。

## 8. 客户端分工

| 层 | 负责 |
|---|---|
| 薄壳 `market.rs`（新，目标 ≤ 700 行） | 拉取索引 / README / 图标（系统代理、15 s 超时、只允许 GitHub 发布下载的重定向、大小上限、ETag 缓存）、下载并校验 SHA-256、安全解压与原子放置 / 删除、维护 Core `settings.json` 的 `skills` 目录与 `packages`、读写 `env.json`、启动对账 |
| 前端 `features/market/` | 索引校验（`packages/protocol`）、搜索 / 筛选 / 排序（中文按双字切分的模糊匹配，在内存中完成）、兼容性判断、环境变量表单、合成 `mcp.json` 条目（复用 `mcp-config.ts` 的校验与合并）；点“安装”直接安装，不弹确认框 |
| 第一方扩展 `primus-market`（新） | 只读工具 `market_search`（读本地缓存的索引，不联网）与 `market_suggest`（推 `primus:market-suggest`，时间线显示带“安装”按钮的卡片，用户点击才安装） |
| Core | 不改 |

新增薄壳命令（附录 B，均补 `mock/` 实现）：`market_index_fetch(force)`、`market_asset(path)`（图标转 `data:` URL）、`market_install(kind, name, version)`、
`market_uninstall(kind, name)`、`market_installed_list`、`market_plugin_set_enabled(name, enabled)`、`market_env_get(name)` / `market_env_set(name, values)`。

## 9. 界面

- 设置·能力中心页签：**Skills** | MCP | 插件，各自展示对应类型的市场条目，默认打开 Skills。地址 `/settings/?group=capabilities&tab=<页签>`，不新增路由；旧 `tab=market` 打开 Skills，旧 `tab=connectors` 打开插件。
  能力中心里没有工作区选择、项目级安装与信任开关（第 2 节第 6 条）。输入框“+”菜单计划加入“从市场添加能力…”。
- 每个市场提供搜索、条目所用的分类与排序（推荐 = 索引顺序、最新上架、最近更新）；不设独立市场汇总页和重复的“精选 / 全部能力”区块。
- 首批四项技能与两个 MCP 示例已从官方源移除；新版索引仅上架 `docx`、`pdf`、`pptx`、`skill-creator`、`xlsx` 五项技能，各配对应图标。MCP 和插件市场暂空；已安装副本不受下架影响。
- 卡片：图标、标题、类别、一句简介、状态按钮（安装 / 已安装 / 有更新 / 不兼容 / 已损坏）；点“安装”直接安装（全局生效），不弹确认框；
  详情抽屉显示 README（markdown-it，禁用 HTML）、需要填写的环境变量、版本列表、更新日志。
- Skills 不再显示手动安装和本机已安装技能列表，不改已有技能或安装方式对应的薄壳命令。MCP 的本机配置在 MCP 页签内单独打开；市场装的服务器标“来自市场 · v1.2.0”，可更新 / 卸载。插件页可以管理独立插件；远程服务的连接、断开见第 16 节。
- 文案进 `strings.ts`；图标只用 `<Icon>`（新增 `store`、`plug` 的 Reicon 映射）；字号只用令牌；长列表虚拟滚动、不套玻璃。

## 10. 分期

| 里程碑 | 周期（估） | 内容 | 验收 |
|---|---|---|---|
| M1 技能市场 | 2 周 | 仓库根三目录与 `market.yaml` 规范、`build-market.mjs`、`market.yml` 发布到 `primus-releases`；`market.rs` 拉取 / 校验 / 安装技能；`<用户根>\skills` 接入 Core；市场页；首批 15–20 个技能 | 干净 Windows 11 上不填链接装上一个技能并在新会话用到；改动包内容后 SHA-256 不符被拒；断网时显示缓存 |
| M2 MCP | 2 周 | Node / Python 预打包流水线、按架构出包、环境变量表单、写 `mcp.json`、连接测试、对账 | 装上一个需要 Key 的 MCP，工具可调用；卸载后 `mcp.json` 与目录无残留 |
| M3 插件与对话推荐 | 2 周 | 插件包（`packages`）、OAuth / API Key 连接、更新检查与角标、`primus-market` 扩展与建议卡片 | 插件扩展被 Core 加载；GitHub 插件 OAuth 连接成功；对话中推荐并一键安装 |

## 11. 风险与取舍

- **不做签名**：索引与安装包的可信度依赖发布仓的账号、分支、工作流和 Release 写权限（SHA-256 写在同一个索引里，不能替代签名）。
  缓解：只有发布作业获临时 Release 写权限，构建工具锁定提交；日后需要时可加 minisign。
- **明文密钥**：同一 Windows 用户下运行的任何程序、以及被 Agent 读取 `mcp.json` 都能拿到 Key（primus-guard 在询问 / 自动编辑模式下读取 App 数据目录要确认，完全访问模式直接放行）。界面已提示。
- **GitHub 可达性**：国内网络下 `github.com` 发布下载可能很慢或失败；失败时提示“市场暂时无法访问”，保留缓存可浏览、已装条目不受影响。
- **插件即代码**：插件扩展与 Core 同权限运行；只上架源码仓里经过 PR 审查的插件。

## 12. 需要同步修改

- 技术方案：第 4.2 节（`<用户根>` 下 `skills\` `mcp\` `plugins\` 与 `app\market\`）、第 13 章（新增 13.6 能力市场）、第 16、18 章（页签与 `tab` 参数）、第 17 章（信任模型、明文环境变量）、第 22.3 节（`market.yml` 与 `market` Release）、附录 A（`primus-market`、`primus:market-suggest`）、附录 B（第 8 节命令）。
- AGENTS.md：仓库地图加 `skills/`、`mcp/`、`plugins/`；第 2.5 节加明文例外。
- `packages/protocol`：索引类型与 `primus:market-suggest`。
- 测试：索引校验与搜索（Vitest，含中文匹配）、`market.rs` 的 SHA-256 校验 / 解压 / 回滚 / 对账（cargo nextest）、端到端“安装技能 → 新会话可见”（e2e，Faux 模型）。

## 13. M1 实现记录（2026-11-22）

已实现（分支 `feat/market-m1`，PR #91 已合并到 `main`）：

- 仓库根 `skills/`（首批 4 个第一方中文技能：周报撰写、会议纪要、中文校对与润色、提交信息）、`mcp/`、`plugins/`（只有 README，
  M2 / M3 之前出现条目即构建失败）；`market.yaml` 规范写在 `skills/README.md`：已知键严格、**未知键报错**（防拼写错误），
  分类与标签只能引用 `scripts/build-market.mjs` 中 `MARKET_META` 声明的键。
- `packages/protocol/src/market.ts`：索引类型、`parseMarketIndex`、SemVer 与兼容范围（`>=` `>` `<=` `<` `=`、空格为“且”、`||` 为“或”、`*`；
  预发布版本只匹配同修订号上带预发布的比较项）、推荐版本。
- `scripts/build-market.mjs`：第 6 节第 1、2（仅技能）、4 步；技能 `name` 必须与目录名相同，Core 只告警的名称 / 长度问题也拒绝；
  第 3 步冒烟留给 M2 / M3。
- `.github/workflows/market.yml`：下载现有 `index.json` → 生成 → 安装包先传、索引最后传 → 删除不在保留清单中的旧附件 → 核对。
- 薄壳 `market.rs`（约 680 行，单测在 `market/tests.rs`）与 5 个命令：`market_index_fetch`、`market_asset`、`market_install`、
  `market_uninstall`、`market_installed_list`；`market_plugin_set_enabled`、`market_env_get` / `market_env_set` 与启动对账随 M2 / M3 加入。
  索引地址常量 `MARKET_BASE_URL` 写在 `builtin.rs`（`updater.rs` 的 `FEED_BASE` 同一模式）；Core `settings.json` 的 `skills`
  目录由 `core_config.rs` 在启动与每次安装前维护（与其他设置写入共用一把锁）。
- 前端 `features/market/`（市场页、搜索 / 筛选 / 排序 / 兼容逻辑与单测）、能力中心页签 市场 | Skills | MCP | 插件，技能页签标出
  “来自市场”的技能（只能启停）。

与本 ADR 正文的差异：

- 附件平铺：图标与 README 用 `icon-<名>.*`、`readme-<名>.md`，不放子目录（Release 附件没有目录）。
- 安装包用 stored（不压缩）zip，保证确定性；技能都是小文本，体积影响可以忽略，M2 的大包再评估。
- 新图标 `store`、`plug` 的 Reicon 映射没有加：需要手动下载 Reicon 包重新生成（AGENTS.md 第 4 节），本次用已有的
  `bulb` / `server` / `puzzle` / `download` 代替。
- 市场列表是两列卡片网格而非虚拟滚动：首批条目很少，条目上百时再改虚拟滚动。
- AGENTS.md 第 2.5 节的明文环境变量例外与 `primus:market-suggest` 类型分别随 M2、M3 加入（M1 不保存任何环境变量）。

## 14. M2 实现记录（2026-11-22）

已实现（本地分支 `feat/market-m2`，基于已合并 M1 的 `main`）：

- `mcp/<名>/market.yaml` 规范写在 `mcp/README.md`：技能共有的键之外有 `runtime`（`node` / `python`）、`entry`（`server/`
  内的相对路径）、`args`（固定参数）、`arch`（`[x64, arm64]`，缺省两者）、`exposure` 与 `env`（变量名 → `label`、
  `description`、`required`、`secret`、`helpUrl`，只声明不带值）；未知键报错，保留名（`PRIMUS_` 开头、`PATH`、
  `NODE_OPTIONS`、`PYTHONPATH` 等）拒绝。`server/` 的内容即安装包根目录。首批两个第一方示例：`datetime`（零依赖、
  不需要 Key）与 `amap-weather`（零依赖、需要高德 Web 服务 Key，`secret: true`）。
- `packages/protocol/src/market.ts`：MCP 版本的 `packages`（架构 → 安装包，与 `package` 二选一，未知架构忽略）、
  `sourceSha256`；模板的 `args` 与环境变量的 `description` / `secret`；`versionPackages`、`packageForArch`、
  `missingRequiredEnv`、`isReservedEnvName` 与 `marketMcpServerEntry`（由模板合成 `mcp.json` 条目，前端安装与 CI 冒烟共用）。
- `scripts/build-market.mjs`：MCP 校验与按架构打包（`mcp-<名>-<版本>-<arch>.zip`，确定性 zip）、密钥扫描（含预装的依赖）、
  上限 20,000 个文件 / 单文件 128 MiB / 单包 256 MiB；有依赖的条目用 `--prebuilt <目录>`（副本放在 `<目录>/<arch>/<名>/`），核对其中源码与仓库
  逐字节一致、多出的文件只在 `node_modules/` / `site-packages/` 下。`scripts/market-mcp.mjs`：`prepare`（复制 `server/`
  并装依赖）与 `smoke`（第 6 节第 3 步，见下）。`.github/workflows/market.yml` 新增 `mcp` 作业（x64：`windows-2025`，
  ARM64：`windows-11-arm`），仍只从 `main` 发布。
- 薄壳：`market.rs` 拆出 `market/install.rs`（安装 / 卸载 / 已安装列表，技能与 MCP 共用）与 `market/mcp.rs`（`env.json`、
  启动对账、`mcp.json` 中已丢失目录的条目）。`market_install` / `market_uninstall` 支持 `kind = mcp`（解到
  `<用户根>\mcp\<名>`，`skill_archive.rs` 的安全规则、上限改为可配置的 `Limits`），`install.json` 记下运行时、入口与服务器名；
  新命令 `market_env_get` / `market_env_set`；`app_info` 增加 `arch`。
- 前端：`features/market/mcp-install.ts`（合成、合并与写入 `mcp.json`，复用 `mcp-config.ts` 的 `setServer` / `nameConflict`
  与 `parseMcpList`）、`mcp-env-form.tsx`（详情抽屉的环境变量表单，`secret` 用密码框，始终提示明文保存）；市场卡片的 MCP
  有必填项未填时先打开详情；安装后自动测试连接，详情里可“测试连接”“保存并重新连接”；MCP 页签标“来自市场 · v版本”，可更新、
  卸载（删除按钮对市场条目同样走卸载）。能力中心仍没有任何工作区与信任操作。
- AGENTS.md 第 2.5 节加“能力市场环境变量明文存本地”例外；技术方案第 4.2、13.6、17.5、22.3 节与附录 B 同步。

与本 ADR 正文的差异：

- **按架构出包的索引写法**：第 5 节示例里 MCP 版本只有一个 `package`；实现为 `packages: { x64, arm64 }`（与 `package`
  二选一，生成器总是写 `packages`），另加 `sourceSha256`：依赖在 CI 上重装的字节未必相同，同名同版本在**源码摘要
  `sourceSha256`、架构集合与 MCP 启动契约均未变**时沿用已发布的安装包；任一项变化（包括新增架构如 `[x64]` → `[x64, arm64]`）
  都必须升版本号，仅修改展示文案（`label`、`description`、`helpUrl`）无需升版本。旧客户端（M1）会因缺 `package`
  跳过这些条目，不影响技能。
- **环境变量声明**：第 5 节只有 `required` / `label` / `helpUrl`；增加 `description` 与 `secret`（密码框）。M2 不做 `headers`
  （远程 MCP 随插件在 M3）。M2 只支持带内置运行时的本地 stdio MCP，`transport: http` 的版本安装时以 `unsupported` 拒绝。
- **冒烟（第 6 节第 3 步）**：除 Core `mcp list --json` 外，先直接按 MCP stdio 协议 `initialize` → `tools/list` 实测（需要
  Key 的服务器用占位值，必须能启动并列出至少一个工具）。冒烟只在 Windows 运行器上真实执行；可单测的逻辑（条目合成、
  装依赖命令、结果判定，以及在 Linux 上用当前 node 对示例条目的真实 stdio 冒烟）在 `scripts/market-mcp.test.ts`。
- **Node 依赖**：内置 `node.exe` 没有 npm，`prepare` 用运行器上 setup-node 的 npm 执行 `npm ci --omit=dev
  --ignore-scripts`（不是“与发布版相同的 Node”装依赖，但运行与冒烟用的是内置 `node.exe`）；不跑安装脚本，原生模块须以
  预编译的可选依赖提供。`package.json` 的 `dependencies` 与 `optionalDependencies` 都算依赖（只声明可选依赖的条目同样
  需要 lock 文件与预装副本，不直接打包源码）。不打 esbuild 单文件。
- **`prepare` 读清单**：用生成器同一个 YAML 解析读 `market.yaml`（带引号、行尾注释的 `runtime` 也认），并按 `arch` 过滤：
  不支持当前架构的条目不复制、不装依赖（否则只有 x64 轮子的依赖会让 ARM64 作业失败、挡住整个发布）。
- **沿用的已发布安装包也要冒烟**：源码没变时发布沿用已发布的包（见上），它们不会在本次重新打包。`smoke --published
  <Release 下载地址>` 读已发布的 `index.json`，对发布时会沿用的包（同名同版本、`sourceSha256` 相同、有本架构的包）下载、
  核对大小与 SHA-256、解压后做与新包相同的 stdio 握手、工具枚举与 Core `mcp list` 冒烟；任何一个失败，`mcp` 作业失败，
  `publish` 不运行。已发布的索引不存在（404，首次发布）时没有可沿用的包。只冒烟本次会沿用的当前版本：索引里保留的
  更早版本是已发布、不会改变的历史包，不随每次发布重新冒烟（否则运行时升级会让旧版本挡住新版本的发布）。
- **同版本的启动模板变了须升版本**：沿用已发布安装包时还比较 MCP 的安装契约（运行时、入口、参数、暴露方式、环境变量名与
  `required` / `secret`），变了就失败；只改展示文案（`label`、`description`、`helpUrl`）可以沿用。
- **冒烟判定**：`initialize` 须返回协商的 `protocolVersion` 并在 `capabilities` 里声明 `tools`；Core 命令行无法运行、超时或
  非零退出时直接判失败，不看已输出的 stdout。安装包里的路径按薄壳解压规则（`skill_archive.rs` 的 `safe_parts`）检查，
  不符合的不打包，只差大小写的路径也拒绝；预装依赖目录里 `.` 开头的数据照常打包（npm 的 `.bin` 除外）；沿用已发布的包时
  不检查本次重装出的包的大小。冒烟解压已发布的包用同一规则。`mcp` 作业总会上传预装工件（没有要预装的条目时只有说明文件），
  `publish` 按架构名逐个下载到固定目录。
- **Python 依赖**：内置 `python.exe -m pip install --target site-packages --no-compile --only-binary=:all: --no-deps`
  （`requirements.txt` 须列出包括传递依赖在内的全部包并用 `==` 锁定，pip 不再现场解析未锁定的版本）；运行时靠在
  `mcp.json` 条目里设 `PRIMUS_PYTHON_PACKAGES=<安装目录>\site-packages`，由内置 Python 的 `sitecustomize.py`（ADR 0010）
  加入 `sys.path`，不另写启动器；`PRIMUS_` 前缀因此对条目声明保留。本次没有 Python 示例条目，Python 路径只有单测覆盖。
- **`mcp.json` 由前端写、薄壳只读**：第 7.3 节“启动对账（薄壳）……`node.exe` 路径不一致时改写”改为：薄壳启动时只做文件
  层面（恢复替换中断前的旧版本、清理 `.` 开头的临时目录与暂存），并在已安装列表里给出 `mcp.json` 中指向已删除目录的服务器
  （`missing`）；改写 `command` 由前端在打开市场或 MCP 页签时完成（`serde_json` 未开 `preserve_order`，薄壳改写会打乱
  用户 `mcp.json` 的键顺序）。`mcp.json` 里缺少市场条目的服务器标“已损坏”，“重新安装”即修复。
- **安装根目录变了**（App 换了安装位置、数据随之迁移）：`mcp.json` 里的 `args[0]` 仍是旧的绝对路径。前端认作市场条目的
  依据除“`args[0]` 在当前安装目录内”外，只接受“`args[0]` 在 `install.json` 记下的安装时目录（`installedDir`，薄壳安装时
  写入、随数据迁移不变）内”，不按路径结构猜（别处同结构的手写副本不算，确认不了归属时不改写、不删除）；对账除 `command` 外，把 `args`、`cwd` 与 `env` 中位于旧目录内的路径
  （如 Python 的 `PRIMUS_PYTHON_PACKAGES`）改到当前安装目录，其余字段不动。更新、修复、卸载与“已损坏”判断都用同一依据。
- **目标版本的运行时**：`market_install` 在动任何文件前确认目标版本要的内置运行时存在，缺失时拒绝（已安装的版本原样保留）。
- **同名手写服务器**：第 7.3 节“安装前提示改名或替换”简化为拒绝安装并提示到 MCP 页签改名或删除。
- **更新时的用户改动**：不询问；启动相关字段（`command`、`args`、`cwd`、`env`）以模板与保存的值为准，其余字段
  （`enabled`、`exposure`、`description`、`timeout`、`toolExposure` 等）保留用户的改动。
- **卸载时的 `env.json`**：第 7.3 节“询问是否一并删除”改为一并删除（M2 验收要求卸载后无残留）；目录已被手动删掉的条目
  卸载时只清 `mcp.json` 条目与 `env.json`。中断与失败的处理见下文第 14.1 节状态机。
- **并发**：薄壳的放置、卸载与 `market_config_mark` 在进程内互斥；前端对同名条目的安装、更新、修复、保存值与卸载整个流程
  （含回滚）排队执行，并在锁内重读安装记录确认界面上的状态仍成立（变了就提示刷新）；市场页一次只做一个操作（同步加锁），
  已安装列表按代次提交、旧快照不再改写 `mcp.json`。`args[0]` 含 `.` / `..` 段的条目不认作市场条目。`env.json` 读取错误
  只报行列，不带出文件里的值。
- **`env.json` 大小**：写入前按含末尾换行的完整序列化结果检查 4 MiB 上限（控制字符转义后可能远大于各值长度之和），超限时报错、
  保留原文件，免得写出下次读不出的文件。
- **环境变量表单**：表单只对应一个版本的模板——要安装、更新或修复时是目标版本（更新时随更新一并保存），已是最新时是当前
  安装的版本（“保存并重新连接”按它的模板校验与写入）；有更新时不提供按旧版本模板的保存。已保存的值读取中或读取失败时
  禁用表单与安装 / 更新 / 保存（读取失败不当作空值，可重新读取），迟到的读取结果不覆盖已有输入；从卡片安装时读不出已保存
  的值则不安装，打开详情提示（没有要填的变量时照常安装）。
- 薄壳 `market.rs` + 子模块非测试代码约 1,180 行（含文档注释），超过第 8 节“≤ 700 行”的目标（MCP 安装、`env.json` 与对账都在其中）；
  已按职责拆成三个文件。
- 正在运行的 MCP 占用文件时（Windows），更新 / 卸载的改名失败，提示关闭相关会话后重试；Core 会话不会因此自动重启 MCP。

### 14.1 MCP 安装 / 更新 / 修复 / 卸载 / 保存值的状态机（2026-11-23）

前几轮按单条审查意见逐个补丁，每次都引入新的半途失败路径（`.replaced-` / `.discarded-` / `.primus-discarded` /
`.removed-` 四种临时标记各有一套对账规则）。改为一个设计：**薄壳只有两种中间状态、一份落盘的操作记录；前端只有一个
“配置待写”标记；所有中断都由同一段收尾代码（重试或启动对账）幂等地补完或回滚。**

**落盘的状态**（`<用户根>` 下，`<名>` 为条目名）：

| 状态 | 位置 | 含义 |
|---|---|---|
| 正式目录 | `mcp\<名>\`（带 `install.json`） | 当前安装。`install.json` 记版本、SHA-256、运行时、入口、`installedDir`（安装时的目录）、`installId`（每次安装新生成的编号，同一个包重装也不同），另有 `configPending`（`mcp.json` 还没确认与它一致；`configEnvOnly` 表示待写的只是保存值）与 `previousDirs`（被取代记录里的旧目录，配置写好前用于认领迁移前的条目） |
| 旧目录 | `mcp\.<名>.old-<编号>\` | 替换或卸载时正式目录整体改名后的名字；恢复还是删除只看操作记录，没有记录的就是待删残留（从不恢复） |
| 操作记录 | `app\market\ops\<类>-<名>.json` | `{op: replace\|remove, id, old_record, committed}`，先落盘（写临时文件、`fsync`、改名）再动目录；同名同时最多一份 |
| 保存的值 | `app\market\env.json` | “要写进配置的值”，整体原子替换；失败时不回退，修复按它补写 |
| 配置条目 | 用户级 `mcp.json` 的同名服务器 | 由前端写；属于市场的依据只有 `args[0]` 在 `dir` / `installedDir` / `previousDirs` 内 |

**薄壳：替换（更新、修复同名目录）**：收尾同名旧操作 → 写操作记录（`replace`，未提交）→ 正式目录改名为旧目录（失败：
撤掉记录、原样报错，什么也没变）→ 暂存的新目录改名为正式目录 → 成功则记“已提交” → 交给收尾。新记录带
`configPending = true`，`previousDirs` = 旧记录的 `previousDirs` + `installedDir`（去掉当前目录）。
**卸载**：收尾同名旧操作（替换中断时先恢复旧版本，再按正常卸载走；收不了尾就报错，值不动）→ 正式目录不在：只幂等地
清 `env.json` → 写操作记录（`remove`）→ 正式目录改名为旧目录（失败：撤掉记录、原样报错；撤不掉也无妨，见下表）→
交给收尾（往前滚）。操作记录先写临时文件并 `fsync`、改名，再落盘所在目录（Unix 上 `fsync` 目录；Windows 上 NTFS
元数据日志按顺序提交，另尽力刷新目录句柄），然后才动安装目录。
**`market_config_mark`**：收尾后按 `installId` 确认还是发起配置的那次安装（排队期间重装过就拒绝，旧确认清不掉新安装的
标记），再改 `configPending`（标记待写只来自保存值，同时置 `configEnvOnly`；清除时一并清 `configEnvOnly` 与 `previousDirs`），`install.json` 同样先落盘再改名。

**收尾 `recover`**（启动对账、同名的每个操作开头、替换与卸载自己的后半段，同一段代码）：

收尾先校验操作编号（PID-十六进制时间-计数）。旧目录存在时，目录及其 `install.json` 都不能是链接，记录必须与操作开始时保存的 `old_record` 一致；不能确认（包括旧日志缺少快照）则保留目录、操作记录和值，不自动处理。

| 记录 | 旧目录 | 正式目录 | 动作 |
|---|---|---|---|
| 无 | — | — | 删掉没有记录的同名旧目录残留 |
| replace | 不在 | — | 已处理完：删记录 |
| replace 未提交 | 在 | 不在 | 新版本没就位：旧目录改回正式目录（回滚） |
| replace 未提交 | 在 | 在、安装编号等于操作编号 | 新版本已就位：先记“已提交”，再删旧目录 |
| replace 未提交 | 在 | 在、归属不明 | 不动、报错（同名操作被挡住，直到归属清楚） |
| replace 已提交 | 在 | — | 删旧目录（删不完留作残留） |
| remove | — | 在 | 卸载还没移走它（崩溃在改名前，或改名失败而记录没撤掉）：视为没有发生，只删记录 |
| remove | — | 不在 | 清 `env.json` 里的值 → 删旧目录 → 删记录 |

任何一步失败都保留记录并报错（只有删旧目录的失败降为残留）；下次从头再走，每一步都幂等。读不出操作记录在不在
（如权限错误）时不当作没有，旧目录原样保留；损坏的操作记录不猜，报错并请用户删除。

**前端（`mcp-install.ts`）**：

- 安装 / 更新 / 修复：锁内重读记录，确认与界面上的一致（丢失与否、版本、目录、`installId`；修复 missing 时须仍是
  missing）→ 校验必填项、`market_env_check`（薄壳按写入时同一段代码校验名字、个数、单值 32 KiB 与整个 `env.json`
  4 MiB 上限，不写入）、同名冲突（用户级 `mcp.json` 与只读的共享 `~/.agents/mcp.json`：用户级同名条目会覆盖共享的）
  与写入后 `mcp.json` 不超过 1 MiB（按最长路径估算），**都在换文件之前** → `market_install`（修复同版本、文件完好的待写安装时跳过，不重新下载）→ 保存值 →
  写 `mcp.json`（补写中断的保存值——记录带 `configEnvOnly`——只改 `env`；补写中断的安装或更新按新模板合成启动字段，
  旧版本声明、新版本不再要的变量随之去掉，保留非启动字段）→
  `market_config_mark(false)` → 测试连接。全新安装在保存值之后失败时按卸载回滚（卸载本身也可重试）；其余情况停在
  “配置待写”。
- 保存值：锁内确认安装没变、配置不是待写、条目仍属于它 → `market_env_check` → `market_config_mark(true)` → 保存
  `env.json` → **只改写条目的 `env`**（模板声明的变量换成新值，平台生成的 `PRIMUS_PYTHON_PACKAGES`、用户自加的变量与
  其余字段不动）→ `market_config_mark(false)`。
- 卸载：锁内确认安装与界面上的一致（排队期间被更新就提示刷新，不替用户卸载新版本）→ 删 `mcp.json` 条目 →
  `market_uninstall`；薄壳失败而安装仍在时放回条目（放不回就停在“缺配置”的已损坏状态，可修复或再卸载）。目录已丢失的
  missing 条目反过来：先 `market_uninstall` 清值，再删条目——清值失败时条目还在，可以再卸载。
- 界面：`configPending`、`missing`、文件缺失、`mcp.json` 缺条目或启动参数与模板不一致，都显示为“已损坏 · 修复”；修复
  就是从中断处往前补的安装。对账（改写 `command` 与迁移后的路径）逐个在同名操作锁内按最新记录进行（与列表快照不是
  同一个安装就跳过），并跳过待写的安装。
- 两个不同条目的保存值在校验与写入之间合计超过 `env.json` 上限时，后一个停在“配置待写”（文件已换好、不用重新下载），
  缩短值后修复即可完成。

**每个中断点之后的状态**（崩溃 = 进程在该步之前退出；失败 = 该步报错）：

| 操作 | 中断点 | 之后 | 用户 / 对账 |
|---|---|---|---|
| 替换 | 写记录、旧目录改名 | 旧版本原样 | 重试即可 |
| 替换 | 新目录就位 | 记录 + 旧目录，正式目录不在 | 收尾回滚到旧版本 |
| 替换 | 提交、删旧目录、删记录 | 新版本就位 + 记录或残留 | 收尾删旧目录 / 记录 |
| 卸载 | 写记录、改名 | 安装与值原样（失败时前端放回条目；崩溃时条目已删，显示“已损坏”） | 重试卸载，或修复补回条目 |
| 卸载 | 清值、删目录、删记录 | 旧目录 + 记录（或残留） | 收尾补清值、删目录 |
| 全新安装 | `market_install` 之后的保存值、写 `mcp.json`、`market_config_mark` | 自动按卸载回滚：回滚成功时无残留；回滚失败且安装仍在时，停在配置待写 | 回滚成功可直接重试安装；回滚失败时到市场页修复或再次卸载 |
| 更新 / 修复 | `market_install` 之后的保存值、写 `mcp.json`、`market_config_mark` | 新文件就位、配置待写 | 界面显示修复；修复同版本不重新下载，补写值与配置 |
| 保存值 | 标记之后任一步 | 配置待写（`env.json` 是新值或原值） | 修复按 `env.json` 补写 |

边界说明：状态机面向**进程异常退出与操作失败**的恢复（操作记录与安装记录先 `fsync` 再原子改名，Windows 目录同步尽力而为），不做解压目录上万文件的硬件断电级逐文件 `fsync`；市场条目以 `<用户根>/mcp/<名>` 及其 `install.json` 为单一真相源，不额外引入独立安装注册表。

测试按这张表逐个故障点、逐种中断方式（失败 / 崩溃）、逐种恢复方式（对账 / 直接重试）断言收敛到一致的稳定状态：薄壳
`market/tests.rs`（`replacement_recovers_from_every_failure_and_crash_point`、`uninstall_recovers_from_every_failure_and_crash_point`），
前端 `mcp-install.test.ts`（“市场 MCP 状态机”：全新安装、更新、迁移后更新、修复丢失目录、保存值 × 每个平台调用）。

**发布脚本**（同一思路：一次判断，处处沿用）：`market-mcp.mjs smoke` 带上已发布索引跑一次生成器得到发布计划（先决定
沿用、只对新包查大小）；新包解压生成器输出的 ZIP 后冒烟（不再从预装目录启动），沿用的已发布包下载、核对、解压后冒烟；
全部通过后把这些包的文件名与 SHA-256 写进 `smoked-<arch>.json` 随工件交给 publish，`build-market.mjs --smoked` 只发布、
只沿用与之一致的字节。冒烟客户端按 MCP 规范回应握手期间服务器发来的 `ping`，等进程退出后再删解压目录。

## 15. M3 第一段：独立 Core 插件（2026-11-24）

- **上游与格式**：`primus-releases/plugins/<名>/market.yaml` 当前使用与技能相同的元数据键，另含至少一个按 Core 约定可发现的
  资源：`extensions/*.js`、`extensions/*.ts`、`extensions/<子目录>/index.js` 或 `index.ts`，以及可选的
  `skills/`、`prompts/`、`themes/`（这三个目录也可单独成包）。资源及辅助文件进入确定性的 `plugin-<名>-<版本>.zip`
  （各架构共用，256 MiB、最多 20,000 项），`market.yaml`、根 README 和声明的图标不进 ZIP。禁止保留的根 `install.json`、
  自定义 `package.json`、`node_modules`、内嵌 `mcp/`。需要第三方依赖的扩展应在上架前打成自包含产物。
- **安装与启停**：复用市场下载、SHA-256 校验、安全解压和目录替换事务。装到 `<用户根>/plugins/<名>` 后，首次安装默认启用；
  在 Core 用户设置 `packages` 中写入专供市场使用的 `../plugins/<名>`。该路径相对于 `<用户根>/core`，移动整个用户目录时
  仍有效。只修改市场写入的字符串，保留其他包与设置。更新、修复保留启停状态；卸载先移除引用，文件未移走时尝试恢复原状态。
  首次激活写设置失败时撤销安装；若进程在首次注册前退出，未注册的包保持停用。启动先恢复目录事务，再剔除丢失、损坏或
  不归市场管理的引用。安装记录的返回数据含 `enabled`（只对插件），启停通过 `market_plugin_set_enabled` 实现。
- **界面**：插件页的详情可以启用、停用或卸载；下架的本机插件仍可管理。只对新启动的 Core 会话生效，不在运行中重载。
  已启用扩展以当前 Windows 用户身份在 Core 中运行，只上架经过审查的官方条目。带 `mcp` 的插件版本不向客户端开放安装。
- **验收与边界**：`pnpm contract:core --case market_plugin` 用生成器打包测试探针，解出实际 ZIP 后，通过真实 Core 的
  `get_commands` 验证它被加载，停用后新 Core 不再注册命令。薄壳与前端单测覆盖安装、更新保留停用状态、回滚和下架后的管理。
  探针不进入官方市场；发布首个实际插件前先更新发布仓中锁定的构建工具 SHA，设定兼容的客户端版本下限，并对实际包冒烟。
  插件自带 stdio MCP、更新提醒角标与对话推荐仍属后续工作。

## 16. M3 第二段：远程插件连接（2026-11-24）

安装与连接分开：安装只添加本机资源。用户在详情看见服务地址后点“连接”，才会登记用户级 MCP、发起验证或打开授权浏览器。例（`plugins/<名>/market.yaml` 的新增部分）：

```yaml
mcp:
  transport: http
  url: https://service.example/mcp
  auth: apiKey
  headers:
    Authorization: { label: 完整的授权请求头值, required: true, secret: true }
```

- `auth: oauth` 不声明请求头；Core `mcp login` 自行打开系统浏览器并保管 OAuth 令牌，`mcp logout` 清除本机凭据。`auth: apiKey` 至少有一个必填请求头，输入完整值（包括服务要求的前缀），只提交声明过的字段。两者均只支持无用户信息、查询或片段的 HTTPS 端点；不支持插件内嵌 stdio 服务。至少一个常规 Core 资源仍是打包要求，例子不自动上架。
- `install.json.connector` 保存已安装版本的公开声明和本机生成的 `owner`，不存密钥。`mcp.json` 的用户级服务器必须同时匹配名字、端点和 `primusMarketPlugin` 标识才可修改。共享 / 手写同名配置不覆盖。每次写配置都按文件版本提交，冲突重读后重新判断。下架或无法读取索引时，仍可凭本机记录断开和卸载。
- API Key 输入框始终掩码并注明“明文保存在本机”。写入 `mcp.json` 的头值按 Core 的字面值规则转义，同时在 `app/market/env.json` 保存明文副本。表单只回填当前已登记服务实际使用的字面值，不会把旧备份自动发给别的端点。备份写失败可重试或断开。CLI 的原文不进入插件页或日志。
- 配置存在只显示“已配置”；OAuth 登录成功或 API Key 的 `mcp list --json` 验证该服务已连接后，才显示“已连接”。取消、超时、验证失败均可重试或断开。断开时 OAuth 先登出再删配置，API Key 同时清除本机保存的值；停用或卸载先执行断开，登出失败保留可重试的安装与配置，重新启用不自动登录。
- 连接契约（地址、认证方式、请求头名及必填/密钥属性、暴露方式）未变的更新保留 `owner` 与连接。契约改变时须升版本号，已配置的用户须先断开，再更新、重新连接；若用户已手动删除或改写登记，成功更新后也清掉旧 API Key 的 `env.json` 副本，不把它带到新端点。更新、启停、连接与卸载共用同名锁；薄壳也拒绝带着登记切换契约、停用或卸载。编辑展示文案不改变契约。
- 发布首个真实服务前仍需用该服务走一次授权与断开验收；测试不使用用户账户，也不发布任何条目。

