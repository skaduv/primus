# ADR 0028：全栈强混淆与密封加密分发

- 状态：已实现（2026-11-27）
- 关联：技术方案第 2.4、3.2、3.3、4.4、5.3、9.4、9.8、16.1、22.1 节；ADR 0007、0008、0010、0011、0018、0020、0025

## 背景

乾元（Primus）以未做 Authenticode 代码签名的 WiX 7 MSI / Burn Setup EXE 分发（ADR 0007、0011）。此前：
1. `resources/agent-core/` 与 `resources/agent-core/extensions/primus-bundle.js` 以明文 JS 落盘，`Primus.exe` 中的前端静态资源为未混淆的静态导出；
2. 内置对话（`ioply`）、内置生图与内置联网搜索密钥虽然仅加密存放在 `builtin.rs`，但生图/搜索仍提供 `Primus.exe --secret builtin:*` 且内置渠道将真实密钥写入 `vault/secrets.bin`，运行在 Core 作业内的 Shell 命令可套取内置密钥；
3. 发布态 `Primus.exe` 未在入口阻断 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` / `ICoreWebView2Settings` 调试能力，且 `.prefer_system_node()` 允许环境覆盖节点运行时。

目标是**在零商业工具、零代码签名且严格控制杀软误报的前提下**，消除安装包与安装目录中的明文自研源码与静态密钥暴露，同时保持 `pnpm dev` / `pnpm dev:web` 开发体验、单个 MSI `< 120MB`、x64 + ARM64 双架构原生构建与历史发布标签重建兼容。

## 决策

### 0. 零误报红线与构建审计顺序

- **构建顺序固定为“先审计、再混淆、后密封”**：`build:core`、`build:extensions`、`smoke:core:dist`、`contract:core:dist`、`build:sbom` 与 `check-forbidden-sdk.mjs --strict` 均在明文产物 `dist/agent-core/` 上完成；通过后才生成 `dist/agent-core-obf/` 并再次运行冒烟与契约测试，最后密封为 `dist/agent-core-sealed/`。
- **杀软零误报红线**：严禁 UPX / 压缩加壳、无签名 OLLVM 全量平坦化、将高熵 `frontend.pak` 通过 `include_bytes!` 塞进无签名 PE、在调用点展开高频栈上单字节 XOR 循环、`javascript-obfuscator` 的 `selfDefending: true` / `disableConsoleOutput: true` 以及 `node -e` 命令行特征。
- **CI 强制接入 Windows Defender 扫描门禁**：`scripts/check-installers.ps1` 在 CI 与发布打包阶段调用 `MpCmdRun.exe -Scan -ScanType 3 -DisableRemediation` 扫描 `Primus.exe`、`PrimusUpdate.exe`、MSI 及密封资源；发版前人工补充火绒与 360 实测。

### 1. M1：Rust 后端加固 + 内置密钥本地回环代理隔离 + WebView2 锁死

- **编译与链接加固**：
  - `[profile.release]` 统一启用 `opt-level = 3`、`lto = "fat"`、`codegen-units = 1`、`strip = "symbols"`、`panic = "abort"`、`overflow-checks = false`。
  - `scripts/build-msi.mjs` 为发布构建附加 `--remap-path-prefix=<repoRoot>=/`、`--remap-path-prefix=<CARGO_HOME>=/c`、`--remap-path-prefix=<RUSTUP_HOME>=/r` 与 `-C link-arg=/DEBUG:NONE`；`scripts/build-bafunctions.mjs` 追加 `/DEBUG:NONE`，清除 PE 中的本机源码路径与 `.pdb` 路径。
  - **更新服务可靠性红线**：`PrimusUpdate.exe`（LocalSystem，ADR 0007）只应用上述编译器/链接器加固，不对内部控制流与验签路径做额外代码混淆，防止破坏静默自动更新。
- **构建期随机流掩码表（取代静态明文掩码）**：
  - `apps/desktop/src-tauri/build.rs` 与 `asr/build.rs` 在构建期读取 `builtin.rs` / `asr` 源配置（源码中三组内置密钥仍只在 `builtin.rs` `#[cfg(any())] mod source_secrets` 各存一处，符合 AGENTS.md 第 2.5 节），以本次构建随机盐生成紧凑流式掩码表，运行时经单一集中解码函数还原到带 `ptr::write_volatile` 清零语义的 `ZeroizingBytes` / `ZeroizingString`，避免数百个调用点内联高频 XOR 循环特征。
  - 同时将 `scripts/node-runtime.json` 对应目标架构的 `node.exe` SHA-256（32 字节原始摘要）固化进二进制。
- **彻底删除 `--secret builtin:*` 并通过 `127.0.0.1:0` 本地代理隔离内置密钥**：
  - 删除 `vault.rs` 中的 `builtin:image` / `builtin:search` 分支；`core_config.rs` 停止把内置渠道密钥写入 `vault/secrets.bin`，启动时自动清理旧版本遗留在保险库中的历史内置密钥。
  - `Primus.exe` 启动 `local_proxy.rs`（仅绑定 `127.0.0.1:0` 随机空闲端口，每次启动生成 256-bit 随机 Bearer 令牌 `PRIMUS_PROXY_TOKEN`，常时字节比较校验、拒绝路径穿越、独立 TLS 1.2 连接器与搜索双密钥故障切换）：
    - 内置对话 `ioply`（`models.json` 指向 `http://127.0.0.1:<port>/chat/v1`，`apiKey: "$PRIMUS_PROXY_TOKEN"`）、内置生图（`PRIMUS_IMAGE_BASE_URL` → `/image/v1`）与内置搜索（`PRIMUS_SEARCH_BASE_URL` → `/search/v1`）均经本地代理转发；
    - 真实上游地址与真实内置密钥永不离开 `Primus.exe`、永不写入 `secrets.bin` 或 `models.json`、永不进入 `node.exe`；`platform/proxy.rs` 确保系统代理的 `NO_PROXY` 始终包含 `localhost,127.0.0.1,::1`。
- **移除 `.prefer_system_node()` + Node 环境净化**：
  - 生产模式只允许运行内置官方签名 `resources/runtime/node.exe`，拉起前逐字节校验其 SHA-256 与编译期固化哈希一致。
  - `supervisor.rs` 除清空 `NODE_OPTIONS` 外，额外清除 `NODE_TLS_REJECT_UNAUTHORIZED`、`NODE_EXTRA_CA_CERTS`、`NODE_USE_SYSTEM_CA`、`SSL_CERT_FILE`、`SSL_CERT_DIR`、`NODE_DEBUG`、`NODE_REDIRECT_WARNINGS`、`NODE_INSPECT_PUBLISH_UID`，并断言参数绝不含 `--inspect*`。
- **WebView2 锁死与 CI 专用编译期特性 `e2e-webdriver`**：
  - `tauri.conf.json` 主窗口显式设 `"devtools": false`。
  - 在 `#[cfg(all(not(debug_assertions), not(feature = "e2e-webdriver")))]` 下：`main.rs` 入口立即清除 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 等环境变量；`platform/webview_permissions.rs` 通过 `ICoreWebView2Settings` 禁用 DevTools、浏览器默认快捷键（F12 / Ctrl+Shift+I / Ctrl+U）与状态栏，同时保留文本选择复制粘贴右键菜单；静态资源响应头带 `Cache-Control: no-store`。
  - 新增 Cargo 编译期 feature `e2e-webdriver`（无任何运行期环境变量开关），**仅 CI 的 x64 端到端与安装矩阵构建传入 `--e2e-webdriver`**；`release.yml` 严禁开启，CI 的 `windows-arm64` 作业亦不开启以同步验证完整锁死路径。

### 2. M2：前端源码级定向混淆 + 外部密封包 `resources/frontend.pak`

- **构建期定向混淆（`scripts/frontend-obfuscate-loader.cjs`）**：
  - 发布构建以 `PRIMUS_OBFUSCATE=1 next build --webpack` 执行（`productionBrowserSourceMaps: false`，`compiler.removeConsole` 保留 `error`），仅对 `apps/desktop/src/**`、`packages/protocol/src/**`、`packages/ui/src/**` 施加 post-loader AST 混淆，跳过 `node_modules/` 与 `.next/`，兼顾首屏性能与打包体积。
  - 严格设置 `ignoreImports: true`（保证 webpack 动态导入 `./tauri`、`xlsx`、`mammoth` 静态可解析）、`selfDefending: false`、`disableConsoleOutput: false`（防止 CSP 拦截 `Function()`）。
- **外部独立密封包 `resources/frontend.pak`（`scripts/seal-frontend.mjs`、`apps/desktop/src-tauri/src/sealed_assets.rs`）**：
  - 将前端静态导出经 `brotli` 压缩后逐文件以 `ChaCha20-Poly1305` 加密写入 `resources/frontend.pak`（格式魔数 `PRFP` v1，索引键为规范化路径的 SHA-256 摘要，不存明文路径）；`tauri.sealed.json` 将 `frontendDist` 指向极简占位目录，使无签名 `Primus.exe` 保持低熵，避免误报与包体膨胀。
  - 使用 `parse5` 精确解析 HTML 中内联 `<script>` 内容计算 SHA-256，供 Tauri `Assets::csp_hashes` 返回 `CspHash::Script`；**严禁返回 `CspHash::Style`**（否则会令 CSP 中 `style-src 'self' 'unsafe-inline'` 失效并破坏样式渲染）。
  - `Primus.exe` 启动时经 `Context::set_assets` 挂载 `SealedAssets`，校验整包 SHA-256 并按需单文件解密；文件句柄通过 `SealedAssetsHandle` 在自动更新与退出前主动释放（随后访问可按需惰性重开），保证静默升级不被锁文件阻断。

### 3. M3：Agent Core 与第一方扩展分级混淆 + Python 辅助脚本精简

- `agent-core/scripts/build-coding-agent-bundle.mjs` 开启 `minifyIdentifiers: true`（已登记在 `agent-core/PATCHES.md` 第三节）。
- `scripts/obfuscate-core.mjs` 在明文审计完成后将 `dist/agent-core/` 复制到 `dist/agent-core-obf/` 并分级处理：
  - `extensions/primus-bundle.js`：高强度 AST 混淆（先 esbuild 压缩标识符，再 RC4 字符串数组 + 字符串拆分 + 控制流平坦化 0.45 + 死代码注入 0.2，`ignoreImports: true`，禁用 `selfDefending` / `disableConsoleOutput`）；
  - Core 中含乾元自研系统提示的分片（匹配“乾元”/“小元”）与 `dist/core/export-html/template.js`：中等强度 AST 混淆（控制流平坦化 0.25，不注入死代码）；
  - 对 `codemode-worker.js` 专项校验不含 `import.meta` 且外部静态 import 仅限 Node 内置模块，防止破坏 `data:` URL Worker；
  - 同步重算 `dist/agent-core-obf/manifest.json`，并由 CI 在 Linux / Windows x64 / Windows ARM64 与发布工作流上再次运行 `smoke:core:dist` 与 `contract:core:dist`。
- `scripts/core-dist.mjs` 对内置 Python `sitecustomize.py` 去除注释与空行，保留 `.py` 文件形态（遵循 PEP 3147，避免隔离模式不认裸 `.pyc`），并经 `python3 ast.parse` 回归验证语法完整。

### 4. M4：`core.dat` 密封 + Context-Aware N-API 加载器 + 单实例 PID 校验管道

- **密封布局**：`resources/agent-core/` 在安装包中仅包含 `core.dat`（`PRCD` v1：Brotli + ChaCha20-Poly1305 按文件加密）、极简引导 `boot.mjs`、`primus_loader.node`（原生模式）与上游 `LICENSE`；磁盘上零明文 `.js`、`manifest.json` 与 `package.json`。
- **Context-Aware Rust N-API 加载器（`apps/desktop/src-tauri/core-loader/`）与无 DLL 回退开关**：
  - `primus_loader.node` 零第三方 N-API 依赖，进程级 `OnceLock<Arc<SealedCoreVfs>>` 存储密钥与索引，首次进入即按需解密单个文件，不将整包解进内存、不在 V8 堆暴露主密钥；支持同一进程内的 Worker Threads 复用，卸载时不销毁全局状态，消除句柄 UB。
  - 若国内杀软对未签名 `.node` DLL 产生侧载误报，可通过 `build-msi.mjs --loader js`（或环境变量 `PRIMUS_CORE_LOADER=js`）即时切换至纯 JS `node:crypto` + `node:zlib` 密封加载回退方案（无需改 Rust 代码或重新设计协议）。
- **完整虚拟文件系统与模块钩子（`scripts/core-vfs-runtime.cjs`）**：
  - 引导钩子经 `node.exe --import file:///.../boot.mjs <虚拟入口>` 注入；同时挂接 `fs` / `fs/promises`（含 `module.syncBuiltinESMExports()`）、`Module._resolveFilename` 与 Node 24 `module.registerHooks`（`resolve` + `load`），支持 ESM、CJS、`require.resolve`（WASM 定位）与目录枚举；保持 `fs.readFileSync` 可写以兼容 `photon.ts`，并令 `existsSync(<coreRoot>/src)` 为 `false` 保持 Core 生产模式分支。
- **单实例 PID 校验命名管道（`apps/desktop/src-tauri/src/sealed_pipe.rs`、`core-loader/src/pipe.rs`）**：
  - `Primus.exe` 每次拉起 Core（含主会话、CLI 与 SSH 探针）前创建一次性命名管道（Windows：`CreateNamedPipeW` + `FILE_FLAG_FIRST_PIPE_INSTANCE` + `PIPE_REJECT_REMOTE_CLIENTS`；Linux：0600 Unix 域套接字），仅接受预设目标子进程 PID（Windows `GetNamedPipeClientProcessId` / Linux `SO_PEERCRED`）的一次连接，下发 32 字节原始主密钥后立即关闭句柄，彻底阻断抢占监听与旁路窃取。
  - 子 Agent 进程（ADR 0025）：`core-vfs-runtime.cjs` 经不可枚举符号 `globalThis[Symbol.for("primus.sealed.subagentPipe")]` 暴露子管道分配器，`packages/extensions/src/subagent/` 在 `spawn` 时转发白名单 `--import` 并通过同一单实例 PID 校验机制向子 Core 进程交付密钥。
- **静默升级句柄释放**：`Supervisor` 对 `node.exe`、`core.dat`、`boot.mjs`、`primus_loader.node` 校验编译期固化 SHA-256 后持有可释放只读句柄，在 `shutdown()`、`update_install` 与启动待装更新前显式释放，保证 WiX 静默升级顺利替换文件。

## 否决的备选方案

1. **V8 字节码剥离 JS 源码**：实测 Node 24 Lazy Compile 下剥离源码会触发 `SyntaxError`（如 `Function.prototype.toString` / 延迟解析失败），维护成本极高且无法覆盖完整 ESM 语义，故否决。
2. **开启 `javascript-obfuscator` `selfDefending: true` / `disableConsoleOutput: true`**：易触发 Windows Defender AMSI 与国内杀软恶意脚本特征，且 `disableConsoleOutput` 使用动态 `Function()` 违反应用 CSP，故全面禁用。
3. **将加密前端 `include_bytes!` 内嵌进 `Primus.exe`**：会导致无签名主程序 PE 整体香农熵飙升、触发杀软启发式加壳误报，故改为独立外部资源 `resources/frontend.pak`。
4. **UPX / 无签名 OLLVM 全量平坦化**：在无代码签名条件下误报率极高，直接违背零误报红线，故否决。
5. **在 `Primus.exe` 中新增 `--smoke-rpc` 等运行期测试后门**：属于可被滥用的隐藏执行面，故否决；端到端测试改用仅限 CI 开启的编译期 Cargo feature `e2e-webdriver`，正式发布构建二进制中完全不存在该路径。
