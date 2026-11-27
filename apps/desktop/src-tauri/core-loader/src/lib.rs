//! 乾元（Primus）密封 Agent Core Context-Aware N-API 加载器（ADR 0028 M4）。
//!
//! - 导出 `napi_register_module_v1`（Context-Aware，不在全局保存 `napi_env` / `napi_value`）；
//! - 进程级全局 `OnceLock<Arc<SealedCoreVfs>>`：主线程通过一次性 PID 校验命名管道接收 32 字节密钥并初始化
//!   `core.dat` 索引，后续所有 `worker_threads` 直接复用，既不重复访问管道，也不将主密钥暴露给 JS 堆；
//! - 子 Agent 管道能力（`pipeCtl`）**不挂在模块 `exports`**，仅在主进程首次 `init()`（`reused == false`）时
//!   一次性返回给 `boot.mjs` 闭包内的受信任启动器，且原生层通过内核进程句柄校验父子关系与映像路径。

mod archive;
mod napi;
mod pipe;

use std::ffi::CStr;
use std::path::Path;
use std::sync::{Arc, OnceLock};

use archive::SealedCoreVfs;
use napi::{
    NAPI_DEFAULT, NAPI_OK, napi_callback_info, napi_env, napi_property_descriptor, napi_value,
};

static VFS: OnceLock<Arc<SealedCoreVfs>> = OnceLock::new();

const VFS_RUNTIME_ENTRY: &str = "__primus_vfs__.cjs";

fn get_vfs() -> Result<&'static Arc<SealedCoreVfs>, String> {
    VFS.get()
        .ok_or_else(|| "primus_loader 尚未初始化".to_owned())
}

unsafe extern "C" fn js_init(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let Ok((argv, argc)) = napi::get_args::<2>(env, info) else {
            return napi::throw(env, "init 参数错误");
        };
        if argc < 1 {
            return napi::throw(env, "init 需要 coreDatPath 参数");
        }
        let core_dat_path = match napi::read_string(env, argv[0]) {
            Ok(s) => s,
            Err(e) => return napi::throw(env, &e),
        };
        let pipe_name = if argc >= 2 {
            napi::read_string(env, argv[1]).unwrap_or_default()
        } else {
            String::new()
        };

        let reused = if VFS.get().is_some() {
            true
        } else {
            if pipe_name.is_empty() {
                return napi::throw(env, "缺少密封内核密钥管道名");
            }
            let key = match pipe::receive_key(&pipe_name) {
                Ok(k) => k,
                Err(e) => return napi::throw(env, &e),
            };
            let vfs = match SealedCoreVfs::open(Path::new(&core_dat_path), key) {
                Ok(v) => Arc::new(v),
                Err(e) => return napi::throw(env, &e),
            };
            VFS.set(vfs).is_err()
        };

        let vfs = match get_vfs() {
            Ok(v) => v,
            Err(e) => return napi::throw(env, &e),
        };
        let runtime_bytes = match vfs.read(VFS_RUNTIME_ENTRY) {
            Ok(Some(b)) => b,
            Ok(None) => return napi::throw(env, "core.dat 缺少内置虚拟文件系统脚本"),
            Err(e) => return napi::throw(env, &e),
        };

        let obj = napi::make_object(env);
        napi::set_prop(env, obj, c"reused", napi::make_bool(env, reused));
        napi::set_prop(env, obj, c"vfsCode", napi::make_buffer(env, &runtime_bytes));
        if !reused {
            let pipe_ctl = napi::make_object(env);
            let ctl_props = [
                prop(c"createChildPipe", js_create_child_pipe),
                prop(c"bindVerifiedChild", js_bind_verified_child),
                prop(c"cancelChildPipe", js_cancel_child_pipe),
            ];
            (napi::fns().define_properties)(env, pipe_ctl, ctl_props.len(), ctl_props.as_ptr());
            napi::set_prop(env, obj, c"pipeCtl", pipe_ctl);
        }
        obj
    }
}

unsafe extern "C" fn js_has(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let Ok((argv, argc)) = napi::get_args::<1>(env, info) else {
            return napi::make_bool(env, false);
        };
        if argc < 1 {
            return napi::make_bool(env, false);
        }
        let Ok(rel) = napi::read_string(env, argv[0]) else {
            return napi::make_bool(env, false);
        };
        let has = get_vfs().is_ok_and(|v| v.has(&rel));
        napi::make_bool(env, has)
    }
}

unsafe extern "C" fn js_is_dir(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let Ok((argv, argc)) = napi::get_args::<1>(env, info) else {
            return napi::make_bool(env, false);
        };
        if argc < 1 {
            return napi::make_bool(env, false);
        }
        let Ok(rel) = napi::read_string(env, argv[0]) else {
            return napi::make_bool(env, false);
        };
        let is_dir = get_vfs().is_ok_and(|v| v.is_dir(&rel));
        napi::make_bool(env, is_dir)
    }
}

unsafe extern "C" fn js_stat(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let Ok((argv, argc)) = napi::get_args::<1>(env, info) else {
            return napi::make_null(env);
        };
        if argc < 1 {
            return napi::make_null(env);
        }
        let Ok(rel) = napi::read_string(env, argv[0]) else {
            return napi::make_null(env);
        };
        let Some(st) = get_vfs().ok().and_then(|v| v.stat(&rel)) else {
            return napi::make_null(env);
        };
        let obj = napi::make_object(env);
        napi::set_prop(env, obj, c"size", napi::make_u32(env, st.size));
        napi::set_prop(env, obj, c"isFile", napi::make_bool(env, st.is_file));
        napi::set_prop(
            env,
            obj,
            c"isDirectory",
            napi::make_bool(env, st.is_directory),
        );
        napi::set_prop(
            env,
            obj,
            c"mtimeMs",
            napi::make_f64(env, st.mtime_ms as f64),
        );
        obj
    }
}

unsafe extern "C" fn js_readdir(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let Ok((argv, argc)) = napi::get_args::<1>(env, info) else {
            return napi::make_null(env);
        };
        if argc < 1 {
            return napi::make_null(env);
        }
        let Ok(rel) = napi::read_string(env, argv[0]) else {
            return napi::make_null(env);
        };
        let Some(names) = get_vfs().ok().and_then(|v| v.readdir(&rel)) else {
            return napi::make_null(env);
        };
        let f = napi::fns();
        let mut arr = std::ptr::null_mut();
        if (f.create_array_with_length)(env, names.len(), &mut arr) != NAPI_OK {
            return napi::make_null(env);
        }
        for (i, name) in names.iter().enumerate() {
            let s = napi::make_string(env, name);
            (f.set_element)(env, arr, i as u32, s);
        }
        arr
    }
}

unsafe extern "C" fn js_read(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let Ok((argv, argc)) = napi::get_args::<1>(env, info) else {
            return napi::throw(env, "read 需要相对路径参数");
        };
        if argc < 1 {
            return napi::throw(env, "read 需要相对路径参数");
        };
        let rel = match napi::read_string(env, argv[0]) {
            Ok(s) => s,
            Err(e) => return napi::throw(env, &e),
        };
        let vfs = match get_vfs() {
            Ok(v) => v,
            Err(e) => return napi::throw(env, &e),
        };
        match vfs.read(&rel) {
            Ok(Some(bytes)) => napi::make_buffer(env, &bytes),
            Ok(None) => napi::make_null(env),
            Err(e) => napi::throw(env, &e),
        }
    }
}

unsafe extern "C" fn js_create_child_pipe(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let vfs = match get_vfs() {
            Ok(v) => v,
            Err(e) => return napi::throw(env, &e),
        };
        let tmp_dir = if let Ok((argv, argc)) = napi::get_args::<1>(env, info)
            && argc >= 1
        {
            napi::read_string(env, argv[0])
                .ok()
                .filter(|s| !s.is_empty())
        } else {
            None
        };
        match pipe::create_child_pipe(vfs.key_copy(), tmp_dir.as_deref().map(Path::new)) {
            Ok((id, pipe_name)) => {
                let obj = napi::make_object(env);
                napi::set_prop(env, obj, c"id", napi::make_f64(env, id as f64));
                napi::set_prop(env, obj, c"pipeName", napi::make_string(env, &pipe_name));
                obj
            }
            Err(e) => napi::throw(env, &e),
        }
    }
}

unsafe extern "C" fn js_bind_verified_child(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let Ok((argv, argc)) = napi::get_args::<2>(env, info) else {
            return napi::make_bool(env, false);
        };
        if argc < 2 {
            return napi::make_bool(env, false);
        }
        let (Ok(id), Ok(pid)) = (napi::read_u64(env, argv[0]), napi::read_u32(env, argv[1])) else {
            return napi::make_bool(env, false);
        };
        napi::make_bool(env, pipe::bind_verified_child_pipe(id, pid))
    }
}

unsafe extern "C" fn js_cancel_child_pipe(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        if let Ok((argv, argc)) = napi::get_args::<1>(env, info)
            && argc >= 1
            && let Ok(id) = napi::read_u64(env, argv[0])
        {
            pipe::cancel_child_pipe(id);
        }
        napi::make_undefined(env)
    }
}

fn prop(name: &'static CStr, method: napi::napi_callback) -> napi_property_descriptor {
    napi_property_descriptor {
        utf8name: name.as_ptr(),
        name: std::ptr::null_mut(),
        method: Some(method),
        getter: None,
        setter: None,
        value: std::ptr::null_mut(),
        attributes: NAPI_DEFAULT,
        data: std::ptr::null_mut(),
    }
}

/// Node-API v8 Context-Aware 模块入口（每次主线程或 Worker 加载时独立传入该线程的 `env`）。
///
/// # Safety
/// 由 Node.js 运行时按 Node-API v8 规范调用，`env` 与 `exports` 必须为宿主传入的有效非空句柄。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn napi_register_module_v1(env: napi_env, exports: napi_value) -> napi_value {
    let props = [
        prop(c"init", js_init),
        prop(c"has", js_has),
        prop(c"isDir", js_is_dir),
        prop(c"stat", js_stat),
        prop(c"readdir", js_readdir),
        prop(c"read", js_read),
    ];
    unsafe {
        (napi::fns().define_properties)(env, exports, props.len(), props.as_ptr());
    }
    exports
}
