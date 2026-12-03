//! 乾元（Primus）薄壳。目标代码量约 4000 行 Rust 以内（第 5.1 节）。
//!
//! 启动顺序：取令牌模式（`--secret`，无窗口）→ 提权修复模式（`--repair-data-dir`）→ 准备数据目录
//! （第 4 章，不可写时弹修复引导）→ 单实例 → 安装待装的更新（有则拉起安装器并退出，第 3.6 节）→
//! 写入内置渠道（仅首次）并按模型渠道生成 Core 配置（第 9.2、9.4 节）→ 主窗口 → 托盘 → 约 10 秒后自动检查更新。
//! 各模块随开发计划逐步实现。

mod account;
mod app_settings;
mod attachments;
mod builtin;
mod channels;
mod commands;
mod core_config;
mod fs_watch;
mod git;
mod images;
mod job;
mod knowledge;
mod local_proxy;
mod maintenance;
mod market;
mod mcp_config;
mod memory_settings;
mod model_catalog;
mod notifications;
mod open_path;
mod paths;
mod platform;
mod preview;
mod preview_protocol;
mod providers;
mod rpc_bridge;
mod scheduler;
mod schedules;
mod sealed_assets;
mod sealed_cache;
mod sealed_pipe;
mod session_index;
mod sessions;
mod shell_detect;
mod skill_archive;
mod skill_discovery;
mod skills;
mod subagent_settings;
mod subagents;
mod supervisor;
mod tray;
mod updater;
mod usage_stats;
mod vault;
mod web_settings;
mod window_placement;
mod workspaces;

use std::sync::Arc;

use tauri::Manager;

/// 后台刷新内置渠道的模型列表；启动与恢复空模型的内置渠道时共用，失败只记日志。
pub(crate) fn spawn_builtin_models_fetch(handle: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let state = handle.state::<core_config::ModelConfigState>();
        if let Err(e) = state.refresh_builtin_models().await {
            eprintln!("[core_config] 内置渠道模型列表获取失败：{e}");
        }
    });
}

/// 安装冒烟正向验收标志：不收任何外部输入，仅通过薄壳正常密钥管道对安装后的 Core 执行一次只读 `get_state` 握手即退出。
const VERIFY_CORE_ARG: &str = "--verify-installed-core";

fn has_verify_core_arg(args: impl IntoIterator<Item = std::ffi::OsString>) -> bool {
    args.into_iter().any(|a| a == VERIFY_CORE_ARG)
}

pub fn run() {
    // Core 经 models.json 的取令牌命令拉起的子进程：不初始化 Tauri、不触发单实例转发，输出令牌后立即退出（第 9.4 节）
    if let Some(id) = vault::parse_secret_arg(std::env::args_os().skip(1)) {
        std::process::exit(vault::run_secret_mode(&id) as i32);
    }

    // Core 知识库扩展在遇到 401 时拉起的受控刷新入口：仅限 Core 作业内调用，绝不暴露刷新令牌
    if knowledge::has_refresh_token_arg(std::env::args_os().skip(1)) {
        std::process::exit(knowledge::run_refresh_token_mode() as i32);
    }

    // 修复引导以管理员身份拉起的子进程：只修复 data 权限，不打开窗口
    if paths::has_repair_arg(std::env::args_os().skip(1)) {
        std::process::exit(paths::run_repair_mode());
    }

    let verify_core_only = has_verify_core_arg(std::env::args_os().skip(1));
    // 启动关键路径计时（进程入口 → 数据目录就绪 → 建窗口 → 显示窗口），只写到标准错误，便于在日志里核对“毫秒级”目标
    let startup = std::time::Instant::now();

    // 数据目录必须在任何其他模块之前就绪；不可写时只引导修复，绝不回退到 AppData（约束 C2）
    let Some(data_paths) = paths::prepare_or_guide() else {
        std::process::exit(1);
    };
    eprintln!(
        "[startup] 数据目录就绪：{} ms",
        startup.elapsed().as_millis()
    );
    platform::configure_webview_data_dir(&data_paths.webview_dir());
    // 系统通知与任务栏归属本应用（ADR 0023）：不是从开始菜单快捷方式启动时也一样
    platform::toast::set_app_user_model_id();

    let resolved_layout = paths::exe_dir().map_err(|e| e.to_string()).map(|exe_dir| {
        supervisor::CoreLayout::resolve(cfg!(debug_assertions), &exe_dir, &paths::repo_root())
    });

    #[cfg(primus_sealed_core)]
    let (sealed_ipc_cfg, sealed_ipc_parents) = resolved_layout
        .as_ref()
        .ok()
        .filter(|layout| layout.sealed.as_ref().is_some_and(|s| s.loader.is_none()))
        .and_then(|layout| {
            let key_bytes = builtin::sealed_core_key();
            let key: [u8; 32] = key_bytes.as_slice().try_into().ok()?;
            let expected_node_exe = layout
                .node
                .parent()
                .is_some_and(|p| !p.as_os_str().is_empty())
                .then(|| layout.node.clone());
            let allowed_parents = Arc::new(std::sync::Mutex::new(std::collections::HashSet::new()));
            let cfg = local_proxy::SealedPipeIpcConfig {
                core_key: sealed_pipe::ZeroizingKey::new(key),
                tmp_dir: data_paths.tmp_dir(),
                expected_node_exe,
                allowed_parents: Arc::clone(&allowed_parents),
            };
            Some((Some(cfg), Some(allowed_parents)))
        })
        .unwrap_or((None, None));
    #[cfg(not(primus_sealed_core))]
    let (sealed_ipc_cfg, sealed_ipc_parents): (
        Option<local_proxy::SealedPipeIpcConfig>,
        Option<local_proxy::AllowedSealedParents>,
    ) = (None, None);

    // 本地回环代理（ADR 0028）：隔离三组内置服务密钥，真实密钥永远不离开 Primus.exe
    let local_proxy = match local_proxy::LocalProxy::start(sealed_ipc_cfg) {
        Ok(proxy) => Some(Arc::new(proxy)),
        Err(e) => {
            eprintln!("[local_proxy] 启动内置服务本地代理失败：{e}");
            None
        }
    };
    let proxy_endpoint = local_proxy.as_ref().map(|p| p.endpoint());

    // 模型配置状态；写入（refresh）放到 setup 中，等单实例插件放行本进程之后再做，
    // 避免被转发后退出的第二个实例改写主实例正在使用的保险库与 models.json
    let model_config = core_config::ModelConfigState::new(
        data_paths.core_dir(),
        data_paths.vault_dir(),
        &data_paths.app_dir(),
    )
    .with_proxy(proxy_endpoint.clone());

    // Core 进程监管：生产模式只用内置官方签名 node.exe（ADR 0028），所有 Core 放进独立作业对象（第 2.2 节）
    let supervisor = resolved_layout.and_then(|layout| {
        supervisor::Supervisor::new(layout, data_paths.clone())
            .map(|s| {
                s.with_proxy(proxy_endpoint)
                    .with_sealed_ipc_parents(sealed_ipc_parents)
            })
            .map_err(|e| format!("无法创建内核进程作业对象：{e}"))
    });
    let supervisor = match supervisor {
        Ok(supervisor) => supervisor,
        Err(message) => {
            if verify_core_only {
                eprintln!("[verify-core] {message}");
            } else {
                platform::show_error(&message);
            }
            std::process::exit(1);
        }
    };

    // 最近工作区与信任状态：users/<SID>/app/workspaces.json（第 15.1 节）
    let workspaces_dir = data_paths.app_dir();
    // 定时任务：users/<SID>/app/schedules（ADR 0030）
    let scheduler = Arc::new(scheduler::Scheduler::new(&data_paths));
    // 渠道插件宿主：users/<SID>/app/channels（ADR 0031）
    let channels = Arc::new(channels::ChannelHost::new(&data_paths));
    // App 设置：users/<SID>/app/settings.json（第 18 章）
    let app_settings = app_settings::AppSettings::load(&workspaces_dir);
    // 内置语音转文字：各模型暂停记录放在 app 目录
    let speech = platform::speech::Speech::new(data_paths.app_dir().join("asr-state.json"));

    // 自动更新（第 3.6 节、ADR 0007）：设置在 users/<SID>/app/update.json，待装包在 users/<SID>/updates/；
    // 公钥在构建时编译进来，没有公钥的构建整体禁用
    let current_version = semver::Version::parse(env!("CARGO_PKG_VERSION"))
        .expect("Cargo.toml 的 version 是合法的 SemVer");
    let updater = Arc::new(
        updater::Updater::new(
            current_version,
            data_paths.updates_dir(),
            &data_paths.app_dir(),
            updater::compiled_pubkey(),
        )
        // --data-dir 指定的数据目录：安装后重新打开时带上，否则新版本会改用默认目录
        .with_relaunch_data_dir(
            (data_paths.source() == paths::DataRootSource::CommandLine)
                .then(|| data_paths.root().to_path_buf()),
        ),
    );

    #[cfg_attr(not(primus_sealed_frontend), allow(unused_mut))]
    let mut context = tauri::generate_context!();
    #[cfg(primus_sealed_frontend)]
    let (sealed_assets_handle, sealed_assets_error): (
        Option<sealed_assets::SealedAssetsHandle>,
        Option<String>,
    ) = match paths::exe_dir() {
        Ok(exe_dir) => {
            let pak_path = exe_dir.join("resources").join("frontend.pak");
            let key_bytes = builtin::sealed_frontend_key();
            let sha_bytes = builtin::sealed_frontend_sha256();
            let key: [u8; 32] = key_bytes
                .as_slice()
                .try_into()
                .expect("sealed frontend key 32 bytes");
            let sha: [u8; 32] = sha_bytes
                .as_slice()
                .try_into()
                .expect("sealed frontend sha256 32 bytes");
            match sealed_assets::SealedAssets::open(&pak_path, &key, &sha) {
                Ok((assets, handle)) => {
                    context.set_assets(Box::new(assets));
                    (Some(handle), None)
                }
                Err(message) => {
                    // 挂载空资产阻断任何明文前端回退；延迟到 setup 执行完待装更新检查后再报错退出，
                    // 确保已下载的有效更新包不会因当前 frontend.pak 损坏而无法安装。
                    context.set_assets(Box::new(sealed_assets::EmptyBlockedAssets));
                    (None, Some(message))
                }
            }
        }
        Err(e) => {
            context.set_assets(Box::new(sealed_assets::EmptyBlockedAssets));
            (None, Some(format!("无法确定程序目录：{e}")))
        }
    };
    #[cfg(not(primus_sealed_frontend))]
    let (sealed_assets_handle, sealed_assets_error): (
        Option<sealed_assets::SealedAssetsHandle>,
        Option<String>,
    ) = (None, None);

    if verify_core_only {
        if let Some(err) = sealed_assets_error {
            eprintln!("[verify-core] {err}");
            std::process::exit(1);
        }
        let code = match supervisor.verify_installed_core_rpc(std::time::Duration::from_secs(25)) {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("[verify-core] {err}");
                1
            }
        };
        if let Some(h) = sealed_assets_handle {
            h.release_lock();
        }
        if let Some(p) = local_proxy {
            p.shutdown();
        }
        std::process::exit(code);
    }

    tauri::Builder::default()
        // 单实例必须最先注册：第二个实例启动时把已有主窗口带到前台（第 2.2 节）
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            tray::show_main_window(app);
        }))
        // 系统文件/文件夹对话框（dialog_pick_folder / dialog_pick_files）
        .plugin(tauri_plugin_dialog::init())
        // 右栏可运行的网页预览（preview_protocol）：只读提供已登记文件夹里的文件，读文件放到阻塞线程池
        .register_asynchronous_uri_scheme_protocol(
            preview_protocol::SCHEME,
            |ctx, request, responder| {
                let app = ctx.app_handle().clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let roots = app.state::<preview_protocol::PreviewRoots>();
                    responder.respond(preview_protocol::respond(&roots, &request));
                });
            },
        )
        // 自动更新：只在 Rust 侧使用（updater.rs），capabilities 不授予 WebView 任何 updater 权限
        .plugin(tauri_plugin_updater::Builder::new().build())
        // WebView2 用户数据放进 data\users\<SID>\webview（约束 C2，第 4.2 节），不落到 %LOCALAPPDATA%：
        // tauri.conf.json 中主窗口设 create: false，在这里按同一份配置创建并指定数据目录
        .setup({
            let webview_dir = data_paths.webview_dir();
            let sessions_dir = data_paths.sessions_dir();
            let subagents_dir = subagents::subagents_dir(&data_paths.artifacts_dir());
            let index_db = data_paths.app_dir().join("index.db");
            let window_state_file = data_paths.app_dir().join("window-state.json");
            let market_skills_dir = data_paths.market_skills_dir();
            let market_dirs = market::MarketDirs::new(&data_paths);
            let checkpoints_dir = data_paths.checkpoints_dir();
            let tmp_dir = data_paths.tmp_dir();
            let user_dir = data_paths.user_dir();
            move |app| {
                eprintln!("[startup] 进入 setup：{} ms", startup.elapsed().as_millis());
                // 待装的更新（第 3.6 节）：插件（含单实例）已初始化，到这里已确认是主实例；在创建窗口、写入模型配置
                // 与拉起 Core 之前处理。仅当确实存在校验通过、即将拉起安装器的待装包时才释放资源只读锁；
                // 用户取消 UAC 时重新获取并复核 frontend.pak 只读锁，避免常规启动出现任何锁空窗。
                let updater = app.state::<Arc<updater::Updater>>().inner().clone();
                let sealed_handle = app
                    .try_state::<Option<sealed_assets::SealedAssetsHandle>>()
                    .and_then(|s| s.inner().as_ref().cloned());
                let mut released_for_startup_update = false;
                if updater::install_on_startup(&updater, || {
                    released_for_startup_update = true;
                    if let Some(ref h) = sealed_handle {
                        h.release_lock();
                    }
                    app.state::<supervisor::Supervisor>().release_resource_locks();
                }) {
                    std::process::exit(0);
                }
                if released_for_startup_update
                    && let Some(ref h) = sealed_handle
                    && let Err(err) = h.reacquire_lock()
                {
                    platform::show_error(&err);
                    std::process::exit(1);
                }
                if let Some(ref message) = sealed_assets_error {
                    platform::show_error(message);
                    std::process::exit(1);
                }
                // 模型配置：确保内置渠道与密钥就绪，删除旧版内置令牌，再按 providers.json 生成
                // Core 的 models.json 与默认模型。
                // 插件（含单实例）在 setup 之前初始化，到这里已确认是主实例。
                // 失败不阻止启动；models_refresh 只重新生成配置，不联网获取渠道模型。
                let model_config = app.state::<core_config::ModelConfigState>();
                let fetch_builtin_models = model_config.prepare_builtin();
                model_config.refresh();
                // 命令工具：Windows 上找得到 PowerShell 时优先用它（Git Bash 只作后备），在拉起 Core 之前写好
                model_config.apply_shell_tools(platform::powershell_available());
                // 能力市场（ADR 0024）：<用户根>/skills 写进 Core 设置的 skills，市场装的技能新会话即可加载；失败只记日志
                if let Err(e) = model_config.ensure_skills_dir(&market_skills_dir) {
                    eprintln!("[market] 未能把市场技能目录加入 Core 设置：{e}");
                }
                // 能力市场启动对账（文件层面）：恢复替换中断前的旧版本、清理残留的临时目录与暂存
                let reconciled = market::reconcile(&market_dirs);
                if reconciled != market::Reconciled::default() {
                    eprintln!(
                        "[market] 启动对账：恢复 {} 个中断替换前的版本，补完 {} 个中断的操作，清理 {} 个临时目录",
                        reconciled.restored, reconciled.finished, reconciled.cleaned
                    );
                }
                if let Err(e) = market::plugin::reconcile(&market_dirs, &model_config) {
                    eprintln!("[market] 未能对账 Core 插件设置：{e}");
                }
                if fetch_builtin_models {
                    // 每次主实例启动后台刷新一次，不阻塞启动；失败时保留现有模型
                    spawn_builtin_models_fetch(app.handle().clone());
                }
                // 会话索引（第 10.2 节）：同样在 setup 中打开，第二个实例不碰主实例的库。
                // 库文件打不开时退回内存库，本次运行内列表照常可用
                let session_index = Arc::new(
                    session_index::SessionIndex::open(&index_db, &sessions_dir)
                        .or_else(|e| {
                            eprintln!("会话索引库打不开，改用内存索引：{e}");
                            session_index::SessionIndex::open_in_memory(&sessions_dir)
                        })
                        .map_err(|e| format!("无法创建会话索引：{e}"))?
                        // 子 Agent 的子会话也入索引（只用于用量统计，ADR 0025）
                        .with_subagents_dir(&subagents_dir),
                );
                let index_notifier = Arc::new(fs_watch::IndexNotifier::default());
                app.manage(session_index.clone());
                app.manage(index_notifier.clone());
                // 会话目录监听与首次全量扫描在后台线程进行，不阻塞窗口创建（第 10.2 节）
                fs_watch::start(session_index, index_notifier);
                let mut config = app
                    .config()
                    .app
                    .windows
                    .iter()
                    .find(|w| w.label == "main")
                    .cloned()
                    .ok_or("tauri.conf.json 缺少 main 窗口配置")?;
                // 先隐藏创建，摆好位置与大小再显示（window_placement）：有上次保存的位置就恢复，
                // 否则在光标所在显示器上居中、宽取工作区的 70%、高取 82%。不用配置里的 center
                // （只按主显示器、按逻辑像素居中，窗口大于工作区时会出屏）
                let min = (
                    config.min_width.unwrap_or(0.0),
                    config.min_height.unwrap_or(0.0),
                );
                let visible = config.visible;
                config.center = false;
                config.visible = false;
                // 开发构建保持 DevTools 可用；正式构建由 tauri.conf.json 与 COM 设置共同锁死
                #[cfg(debug_assertions)]
                {
                    config.devtools = Some(true);
                }
                #[cfg(all(not(debug_assertions), not(feature = "e2e-webdriver")))]
                {
                    config.devtools = Some(false);
                }
                let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
                    .data_directory(webview_dir);
                // 发布构建禁止 WebView2 把静态前端资产落入磁盘 HTTP 缓存（ADR 0028）
                #[cfg(not(debug_assertions))]
                let builder = builder.on_web_resource_request(|_req, resp| {
                    resp.headers_mut().insert(
                        http::header::CACHE_CONTROL,
                        http::HeaderValue::from_static("no-store, no-cache, must-revalidate"),
                    );
                    resp.headers_mut().insert(
                        http::header::PRAGMA,
                        http::HeaderValue::from_static("no-cache"),
                    );
                });
                let window = builder.build()?;
                eprintln!("[startup] 主窗口已创建：{} ms", startup.elapsed().as_millis());
                let state_file = window_state_file;
                let saved = window_placement::load(&state_file);
                let restored = saved.filter(|s| restore_main_window(app.handle(), &window, s, min));
                if restored.is_none() {
                    place_main_window(app.handle(), &window, min);
                }
                let tracker = Arc::new(window_placement::PlacementTracker::new(
                    state_file, restored,
                ));
                app.manage(tracker.clone());
                let observe = {
                    let tracker = tracker.clone();
                    move |w: &tauri::WebviewWindow| {
                        if let (Ok(pos), Ok(size)) = (w.outer_position(), w.outer_size()) {
                            tracker.observe(
                                window_placement::Bounds {
                                    x: pos.x,
                                    y: pos.y,
                                    width: size.width,
                                    height: size.height,
                                },
                                w.is_maximized().unwrap_or(false),
                                w.is_minimized().unwrap_or(false),
                            );
                        }
                    }
                };
                // 记下摆好后的初始外框：用户没动过窗口时下次也按这次的位置打开
                observe(&window);
                let tracked = window.clone();
                window.on_window_event(move |event| match event {
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                        observe(&tracked)
                    }
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        tracker.flush();
                        // 有会话正在运行时关闭窗口只隐藏到托盘，Agent 继续运行（第 5.5 节）
                        if tray::keep_in_tray_on_close(&tracked) {
                            api.prevent_close();
                        }
                    }
                    _ => {}
                });
                // App 自己的页面直接授予麦克风权限（语音输入的波形），不弹 WebView2 权限框
                platform::auto_grant_microphone(&window);
                // 发布构建加固 WebView2 COM 设置并清理磁盘缓存（ADR 0028）
                platform::harden_webview(&window);
                if visible {
                    window.show()?;
                }
                eprintln!("[startup] 主窗口已显示：{} ms", startup.elapsed().as_millis());
                // 托盘：运行中会话数、打开窗口、退出（tray）。创建失败只记日志、不阻止启动：
                // 托盘没就绪时关闭窗口不隐藏，改为询问是否退出（tray::keep_in_tray_on_close）
                if let Err(e) = tray::init(app.handle()) {
                    eprintln!("[tray] 托盘创建失败：{e}");
                }
                // 定时任务的计时线程（ADR 0030）
                scheduler::start(app.handle());
                // 自动恢复已绑定的渠道插件（ADR 0031）
                channels::start(app.handle());
                // 主窗口起来后约 10 秒自动检查更新，之后每 24 小时一次（自动更新关闭时跳过，失败只记日志）
                updater::start_auto_check(app.handle().clone(), updater);
                // 启动时只比对了 users/<SID> 根目录的 DACL：后台低优先级校验子树里有没有移入的、带过期继承权限的子项，
                // 有就重设并向子树传播（Windows；第 4.3 节）
                platform::spawn_user_dir_subtree_check(user_dir);
                // 后台维护：约 1 分钟后清理 Core 临时目录里超过 24 小时的文件，并对空闲的检查点影子仓库做 git gc
                maintenance::spawn_startup(checkpoints_dir, tmp_dir);
                Ok(())
            }
        })
        .manage(data_paths)
        .manage(local_proxy)
        .manage(sealed_assets_handle)
        .manage(supervisor)
        .manage(sessions::AppSessions::default())
        .manage(preview_protocol::PreviewRoots::default())
        .manage(workspaces::Workspaces::new(&workspaces_dir))
        .manage(app_settings)
        .manage(model_config)
        .manage(updater)
        .manage(speech)
        .manage(Arc::new(notifications::NotificationHub::default()))
        .manage(scheduler)
        .manage(channels)
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::settings_get,
            commands::settings_set,
            commands::ssh_connect,
            commands::ssh_credential_status,
            commands::ssh_clear_secret,
            commands::usage_stats,
            commands::usage_heatmap,
            commands::window_set_bounds,
            commands::open_external,
            commands::open_path,
            commands::reveal_path,
            commands::preview_file,
            commands::preview_file_bytes,
            commands::preview_dir,
            commands::preview_serve,
            commands::workspace_open,
            commands::workspace_list,
            commands::workspace_remove,
            commands::workspace_inspect,
            commands::workspace_trust,
            commands::skills_list,
            commands::skill_stage,
            commands::skill_install,
            commands::skill_discard,
            commands::skill_delete,
            commands::skill_set_enabled,
            commands::market_index_fetch,
            commands::market_asset,
            commands::market_install,
            commands::market_uninstall,
            commands::market_installed_list,
            commands::market_plugin_set_enabled,
            commands::channel_status,
            commands::channel_connect,
            commands::channel_auth_input,
            commands::channel_disconnect,
            commands::channel_watch,
            commands::channel_unwatch,
            commands::market_env_get,
            commands::market_env_set,
            commands::market_config_mark,
            commands::market_env_check,
            commands::mcp_config_read,
            commands::mcp_config_write,
            commands::mcp_list,
            commands::mcp_login,
            commands::mcp_logout,
            commands::dialog_pick_folder,
            commands::dialog_pick_files,
            commands::image_save,
            commands::subagent_transcript,
            commands::subagent_settings_get,
            commands::subagent_settings_set,
            commands::web_settings_get,
            commands::web_settings_set,
            commands::memory_settings_get,
            commands::memory_settings_set,
            commands::knowledge_request,
            commands::knowledge_auth_status,
            commands::knowledge_auth_login,
            commands::knowledge_auth_logout,
            commands::notification_settings_get,
            commands::notification_settings_set,
            commands::notification_show,
            commands::notification_watch,
            commands::schedule_list,
            commands::schedule_save,
            commands::schedule_delete,
            commands::schedule_set_enabled,
            commands::schedule_run_now,
            commands::schedule_stop,
            commands::schedule_runs,
            commands::schedule_watch,
            commands::session_default_workspace,
            commands::session_list,
            commands::session_list_archived,
            commands::session_search,
            commands::session_watch,
            commands::session_archive,
            commands::session_delete,
            commands::session_open,
            commands::session_close,
            commands::core_send,
            commands::core_restart,
            commands::auth_status,
            commands::auth_login,
            commands::auth_logout,
            commands::models_get,
            commands::models_refresh,
            commands::models_set_default,
            commands::models_watch,
            commands::providers_list,
            commands::provider_save,
            commands::provider_delete,
            commands::provider_fetch_models,
            commands::update_status,
            commands::update_watch,
            commands::update_check,
            commands::update_settings_set,
            commands::update_install,
            commands::git_branch,
            commands::attachment_image,
            commands::speech_available,
            commands::speech_start,
            commands::speech_audio,
            commands::speech_stop,
        ])
        .build(context)
        .expect("failed to build Primus")
        .run(|app, event| {
            // 正常退出时主动结束 Core 与渠道进程；异常退出由 Job Object 兜底
            if let tauri::RunEvent::Exit = event {
                if let Some(tracker) = app.try_state::<Arc<window_placement::PlacementTracker>>() {
                    tracker.flush();
                }
                if let Some(channels) = app.try_state::<Arc<channels::ChannelHost>>() {
                    channels.shutdown();
                }
                // 退出时安装已下载的更新（ADR 0007）：自动更新开启、有待装包、没有运行中的 Agent 时，结束 Core 后交给
                // 更新服务静默安装（不重新打开）；有 Agent 在跑就留到下次（下次退出或启动）
                let updater = app.state::<Arc<updater::Updater>>();
                let sessions = app.state::<sessions::AppSessions>();
                let hold = if updater.wants_install_on_exit() {
                    sessions.hold_for_update(false)
                } else {
                    None
                };
                app.state::<supervisor::Supervisor>().shutdown();
                if let Some(h) = app
                    .try_state::<Option<sealed_assets::SealedAssetsHandle>>()
                    .and_then(|s| s.inner().as_ref().cloned())
                {
                    h.release_lock();
                }
                if let Some(proxy) = app
                    .try_state::<Option<Arc<local_proxy::LocalProxy>>>()
                    .and_then(|s| s.inner().as_ref().cloned())
                {
                    proxy.shutdown();
                }
                if let Some(hold) = hold {
                    updater::install_on_exit(&updater);
                    // 进程随即退出：不放开“安装中”标记，不再接受新的 prompt
                    std::mem::forget(hold);
                }
            }
        });
}

/// 按上次保存的位置恢复主窗口；保存的位置已不在任何显示器上时返回 false（改用首次摆法）。
fn restore_main_window(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
    saved: &window_placement::SavedPlacement,
    min: (f64, f64),
) -> bool {
    let monitors: Vec<_> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let area = m.work_area();
            (
                window_placement::WorkArea {
                    x: area.position.x,
                    y: area.position.y,
                    width: area.size.width,
                    height: area.size.height,
                },
                m.scale_factor(),
            )
        })
        .collect();
    let Some(bounds) = window_placement::restore_bounds(saved, &monitors, min) else {
        return false;
    };
    if !set_bounds_twice(window, bounds) {
        return false;
    }
    if saved.maximized {
        let _ = window.maximize();
    }
    true
}

/// 设两次：第一次把窗口移到目标显示器，跨缩放比例时系统会按新 DPI 调整窗口大小；第二次定下最终的物理尺寸与位置。
fn set_bounds_twice(window: &tauri::WebviewWindow, bounds: window_placement::Bounds) -> bool {
    for _ in 0..2 {
        if let Err(e) =
            platform::set_window_bounds(window, bounds.x, bounds.y, bounds.width, bounds.height)
        {
            eprintln!("主窗口摆放失败：{e}");
            return false;
        }
    }
    true
}

/// 主窗口首次摆放：光标所在显示器（取不到时为主显示器）的工作区内居中，宽为工作区的 70%、高为 82%（window_placement）。
fn place_main_window(app: &tauri::AppHandle, window: &tauri::WebviewWindow, min: (f64, f64)) {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        let _ = window.center();
        return;
    };
    let area = monitor.work_area();
    let bounds = window_placement::first_run_bounds(
        window_placement::WorkArea {
            x: area.position.x,
            y: area.position.y,
            width: area.size.width,
            height: area.size.height,
        },
        monitor.scale_factor(),
        min,
    );
    if !set_bounds_twice(window, bounds) {
        let _ = window.center();
    }
}
