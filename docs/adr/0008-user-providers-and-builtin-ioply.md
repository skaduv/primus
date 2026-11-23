# 0008 用户自配模型渠道与内置 ioply 渠道

- 状态：已接受（取代 [ADR 0005](0005-builtin-model-config-and-account.md)）
- 日期：2026-11-07

## 背景
ADR 0005 在账号服务接入前用一份内置客户端配置（`builtin/catalog.json`）+ 内置网关令牌 + “内置测试账号”跑通了对话闭环。实际使用中暴露出几个问题：模型清单写死在安装包里，网关新增或下线模型都要发版；用户想接自己的 OpenAI / Anthropic 兼容网关时没有入口；CI 的内置模型真实冒烟依赖外部网关，经常因限流失败。项目负责人决定：模型由用户在设置中自行管理（“模型渠道”），账号服务以后再接；同时保留一个开箱即用的预置渠道。

## 决策

### 渠道由用户管理
- 设置·模型新增“模型渠道”：用户可添加、编辑、启用 / 停用、删除渠道。一个渠道 = 名称 + 协议（只允许 `openai-responses`、`anthropic-messages`，约束 C1）+ 接口地址（`http://` 或 `https://`）+ API 密钥 + 模型清单（每个模型的上下文长度、最大输出、是否支持图片 / 思考可调）。
- 渠道保存在 `data/users/<SID>/app/providers.json`（`{ version: 1, providers: [...] }`，不含密钥；结构体拒绝未知字段，`apiKey` 出现即整份拒绝）。写入先写同目录临时文件再替换；文件损坏时读取报错并在设置与输入框提示，下一次保存先备份为 `providers.json.bak` 再从空配置开始。
- 每个渠道的密钥存进 DPAPI 保险库 `provider:<渠道 ID>`。返回给 WebView 的只有 `hasKey` 与末 4 位 `keyHint`（密钥少于 8 个字符时不提示）；编辑时 `apiKey` 缺省表示保留已存密钥，空字符串或含控制字符的密钥被拒绝。删除渠道同时删除其密钥。
- Core 的 `models.json` 只收录“启用 + 已存密钥 + 至少一个模型”的渠道，供应商键 = 渠道 ID，`apiKey` 写成 `!"<Primus.exe>" --secret provider:<渠道 ID>`。`--secret` 模式只接受 `provider:<合法渠道 ID>` 形式的名字，Job Object 校验不变。默认模型失效（渠道被删、停用或模型被去掉）时回退为第一个可用模型，没有可用模型时清除；`models_get.error` 给出“还没有可用的模型”。
- 模型列表获取（`provider_fetch_models`）由薄壳发起，不保存：openai-responses 为 `GET {baseUrl}/models`（Bearer），anthropic-messages 为 `GET {baseUrl}/v1/models`（`baseUrl` 已以 `/v1` 结尾时不重复，`x-api-key` + `anthropic-version: 2023-06-01`），15 秒超时、系统代理。错误只返回分类文案（HTTP 状态 / 超时 / 连不上 / 格式不对），不带地址、密钥与响应正文。HTTP 客户端复用自动更新插件依赖树里已有的 `reqwest` 0.13.5 + `rustls` 0.23.46（ring、tls12），不引入新的 HTTP 栈。
- 新模型的能力（上下文长度、最大输出、图片输入、思考）逐项按 接口返回的字段 → 已知模型能力表 → 默认参数（不思考、仅文本、128,000 / 32,000）取，已保存的模型保留用户改过的参数（2026-11-07 补充）。很多网关的 `/models` 只有 `id`，原先所有模型都落到默认参数、思考强度滑块不显示；能力表由脚本从 Core 锁定的模型目录生成并嵌入薄壳（`model_capabilities.json`，`pnpm check:model-capabilities` 核对同步），不另造数据源；目录里没有的按模型系列推断（技术方案第 9.3 节）。
- 能力表补充（2026-11-08）：收录 Kimi 编程套餐（`kimi-coding`）；匹配增加档位后缀（`-pro`、`-mini`、`-turbo` 等，只用于查表）、Kimi 系列规则与“逐段去尾直到命中”；模型 ID 允许含 `/`（`厂商/模型`），`<渠道 ID>/<模型 ID>` 只按第一个 `/` 拆分；重新获取时，能力仍是默认参数的已保存模型视为未识别，按新规则重新识别。
- 会话中的能力以 Core 为准（2026-11-08）：前端判断能否看图、思考档位与显示上下文长度时用 Core 的 `get_available_models`（与 Core 实际请求用的是同一份），设置里的值只在会话打开前和 Core 没报告时使用。
- 获取模型列表留在薄壳，不改用 Core 扩展的 `refreshModels` 挂钩（2026-11-08 评估）：RPC 协议没有联网刷新模型的命令，挂钩只能由扩展在已有会话里自己触发；设置页要在保存之前、没有 Core 进程时用草稿密钥测试获取，挪进 Core 就得为设置页单独拉起 Core 并把未保存的密钥交给它；其结果也不写回 `providers.json`，渠道管理要重写。详见技术方案第 9.3 节。若以后要做“会话中自动发现新模型”，可在 `primus-auth` 里用该挂钩补充，设置页的获取仍留在薄壳。
- 运行中的 Core 随 `models.json` 更新：`primus-auth` 监听该文件并在每轮对话前核对，变化时让 Core 重新读取并只为新增 / 变更的渠道取密钥；换密钥时薄壳原样重写一次 `models.json` 作为信号（技术方案第 9.4 节）。
- 新增命令 `providers_list`、`provider_save`、`provider_delete`、`provider_fetch_models`、`models_watch`（附录 B）；`models_get` / `models_refresh` / `models_set_default` 形状不变，`models_refresh` 只重读 `providers.json` 并重写 `models.json`，不联网。

### 内置 ioply 渠道（种子）
- 首次启动（`providers.json` 不存在）写入一个预置渠道 `ioply`（openai-responses，地址见 `apps/desktop/src-tauri/src/builtin.rs` 的 `SEED_BASE_URL`，内置地址只写在这一处），密钥写入保险库后再写文件；模型清单起初为空。只要渠道仍是启用的种子配置，主实例每次启动都会在后台获取一次模型清单，有缓存时可先使用缓存；恢复种子配置并保存时，若模型清单为空也会立即获取，无需重启。
- 2026-11-12 起，未被修改且启用的内置渠道作为隐藏的系统渠道：`providers_list` 返回 `hidden: true`，设置·模型的渠道管理不显示它，用户不能从界面编辑、停用或删除；它的模型仍正常显示在模型选择器中。用户修改或停用后，该渠道不再隐藏，按普通渠道显示，避免旧安装升级后无法恢复。
- 密钥只放在 `apps/desktop/src-tauri/src/builtin.rs` 的常量 `BUILTIN_API_KEY` 一处。项目负责人明确选择直接内置在源码中，并知悉仓库公开、任何人都能取出使用该渠道额度的风险，会自行更换密钥。未被修改且启用的内置渠道启动时（以及用户在界面上把它恢复为种子配置时，不论模型清单是否为空），保险库里没有密钥或是历史内置密钥时同步为当前常量；历史密钥只以 SHA-256 摘要（`LEGACY_API_KEY_SHA256`）记录，不存明文；用户自己换的密钥不覆盖。
- 更换内置地址只改 `SEED_BASE_URL`：自动更新后，旧安装里 ID、名称、协议与种子一致而地址不同的 ioply，启动时迁移到当前地址并清空模型清单（启用时随后重新获取；停用的保持停用），代码中不保留旧地址。改过名称或协议的不迁移；只改了地址的 ioply 也会被改回内置地址，要用自己的地址请新建渠道。
- 获取到非空列表且渠道自请求以来未发生变化时，同步网关增减的模型，沿用模型合并规则保留仍存在的模型已保存的参数。清单有变化才写回、重新生成 Core 配置并经 `models_watch` 推送；失败或返回空列表时保留缓存，下次启动再尝试。不会自动刷新用户自配渠道。

### 账号与迁移
- 没有账号：`auth_status` 返回 `{ loggedIn: false, account: null, loginAvailable: false }`，`auth_login` / `auth_logout` 返回 `notAvailable`。对话不需要登录；设置·账号显示“未登录”与说明。
- 删除 `builtin/catalog.json`、内置测试账号、`pnpm smoke:builtin`（`scripts/builtin-models.mjs`）与 CI 中的内置模型真实冒烟。
- 旧版安装升级：保险库中的 `model-token` 每次启动删除；旧的内置默认模型不在新列表中，按“默认模型失效”规则回退。

## 后果
- 网关增减模型无需客户端发版，下次启动会自动同步。首次可用仍依赖 ioply 的模型列表接口可达；接口暂时不可达时仍可显示已有缓存，用户也可以添加自己的渠道。
- ioply 渠道是内网 HTTP 地址，密钥随公开源码分发；这是项目负责人接受的风险。
- CI 不再有真实模型冒烟；真实模型验证改为发布前人工执行（第 23 章）。
- 接入账号服务时：账号下发的配置作为一个只读渠道并入同一套 `models.json` 生成逻辑，`auth_*` 接入 PKCE 登录；“用户自配渠道”是否保留另行决定并写新 ADR。
