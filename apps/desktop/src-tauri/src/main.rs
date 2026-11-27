// 发布构建时不弹出控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // 正式发布构建入口清除 WebView2 注入类环境变量（防止 --remote-debugging-port 等注入）；
    // 仅在开发构建或 CI 专用的编译期 feature `e2e-webdriver` 下放行（ADR 0028）。
    #[cfg(all(not(debug_assertions), not(feature = "e2e-webdriver")))]
    {
        for var in [
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
            "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE",
            "WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER",
        ] {
            // SAFETY: 此时处于进程入口单线程阶段，尚未拉起任何子线程或初始化 WebView2。
            unsafe {
                std::env::remove_var(var);
            }
        }
    }
    primus_lib::run();
}
