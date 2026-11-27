//! 零外部依赖的极简 Node-API v8 动态绑定层（Context-Aware）。
//!
//! 从宿主 `node` / `node.exe` 动态解析标准 C `napi_*` 符号（一次解析存入 `OnceLock`），
//! 既无需 `node-gyp` / `node.lib`，也绝不在全局保存 `napi_env` 或 `napi_value`，天然支持主线程与所有 Worker Threads。

#![allow(non_camel_case_types)]

use std::ffi::{CStr, c_char, c_void};
use std::sync::OnceLock;

#[repr(C)]
pub struct napi_env__ {
    _unused: [u8; 0],
}
pub type napi_env = *mut napi_env__;

#[repr(C)]
pub struct napi_value__ {
    _unused: [u8; 0],
}
pub type napi_value = *mut napi_value__;

#[repr(C)]
pub struct napi_callback_info__ {
    _unused: [u8; 0],
}
pub type napi_callback_info = *mut napi_callback_info__;

pub type napi_status = i32;
pub const NAPI_OK: napi_status = 0;

pub type napi_callback =
    unsafe extern "C" fn(env: napi_env, info: napi_callback_info) -> napi_value;

#[repr(C)]
pub struct napi_property_descriptor {
    pub utf8name: *const c_char,
    pub name: napi_value,
    pub method: Option<napi_callback>,
    pub getter: Option<napi_callback>,
    pub setter: Option<napi_callback>,
    pub value: napi_value,
    pub attributes: u32,
    pub data: *mut c_void,
}

pub const NAPI_DEFAULT: u32 = 0;

pub struct NapiFns {
    pub define_properties: unsafe extern "C" fn(
        env: napi_env,
        object: napi_value,
        property_count: usize,
        properties: *const napi_property_descriptor,
    ) -> napi_status,
    pub get_cb_info: unsafe extern "C" fn(
        env: napi_env,
        cbinfo: napi_callback_info,
        argc: *mut usize,
        argv: *mut napi_value,
        this_arg: *mut napi_value,
        data: *mut *mut c_void,
    ) -> napi_status,
    pub get_value_string_utf8: unsafe extern "C" fn(
        env: napi_env,
        value: napi_value,
        buf: *mut c_char,
        bufsize: usize,
        result: *mut usize,
    ) -> napi_status,
    pub get_value_uint32:
        unsafe extern "C" fn(env: napi_env, value: napi_value, result: *mut u32) -> napi_status,
    pub get_value_double:
        unsafe extern "C" fn(env: napi_env, value: napi_value, result: *mut f64) -> napi_status,
    pub create_string_utf8: unsafe extern "C" fn(
        env: napi_env,
        str_ptr: *const c_char,
        length: usize,
        result: *mut napi_value,
    ) -> napi_status,
    pub create_uint32:
        unsafe extern "C" fn(env: napi_env, value: u32, result: *mut napi_value) -> napi_status,
    pub create_double:
        unsafe extern "C" fn(env: napi_env, value: f64, result: *mut napi_value) -> napi_status,
    pub get_boolean:
        unsafe extern "C" fn(env: napi_env, value: bool, result: *mut napi_value) -> napi_status,
    pub get_null: unsafe extern "C" fn(env: napi_env, result: *mut napi_value) -> napi_status,
    pub get_undefined: unsafe extern "C" fn(env: napi_env, result: *mut napi_value) -> napi_status,
    pub create_object: unsafe extern "C" fn(env: napi_env, result: *mut napi_value) -> napi_status,
    pub set_named_property: unsafe extern "C" fn(
        env: napi_env,
        object: napi_value,
        utf8name: *const c_char,
        value: napi_value,
    ) -> napi_status,
    pub create_array_with_length:
        unsafe extern "C" fn(env: napi_env, length: usize, result: *mut napi_value) -> napi_status,
    pub set_element: unsafe extern "C" fn(
        env: napi_env,
        object: napi_value,
        index: u32,
        value: napi_value,
    ) -> napi_status,
    pub create_buffer_copy: unsafe extern "C" fn(
        env: napi_env,
        length: usize,
        data: *const c_void,
        result_data: *mut *mut c_void,
        result: *mut napi_value,
    ) -> napi_status,
    pub throw_error:
        unsafe extern "C" fn(env: napi_env, code: *const c_char, msg: *const c_char) -> napi_status,
}

// SAFETY: NapiFns 仅包含宿主进程导出函数指针，进程生命周期内不变
unsafe impl Send for NapiFns {}
unsafe impl Sync for NapiFns {}

#[cfg(windows)]
unsafe fn load_sym(name: &CStr) -> *const c_void {
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    unsafe {
        let hmod = GetModuleHandleW(std::ptr::null());
        match GetProcAddress(hmod, name.as_ptr().cast()) {
            Some(f) => f as *const c_void,
            None => std::ptr::null(),
        }
    }
}

#[cfg(unix)]
unsafe fn load_sym(name: &CStr) -> *const c_void {
    unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) }
}

macro_rules! resolve {
    ($sym:literal, $ty:ty) => {{
        let ptr = load_sym(CStr::from_bytes_with_nul(concat!($sym, "\0").as_bytes()).unwrap());
        assert!(!ptr.is_null(), concat!("missing host N-API symbol: ", $sym));
        std::mem::transmute::<*const c_void, $ty>(ptr)
    }};
}

pub fn fns() -> &'static NapiFns {
    static FNS: OnceLock<NapiFns> = OnceLock::new();
    FNS.get_or_init(|| unsafe {
        NapiFns {
            define_properties: resolve!(
                "napi_define_properties",
                unsafe extern "C" fn(
                    napi_env,
                    napi_value,
                    usize,
                    *const napi_property_descriptor,
                ) -> napi_status
            ),
            get_cb_info: resolve!(
                "napi_get_cb_info",
                unsafe extern "C" fn(
                    napi_env,
                    napi_callback_info,
                    *mut usize,
                    *mut napi_value,
                    *mut napi_value,
                    *mut *mut c_void,
                ) -> napi_status
            ),
            get_value_string_utf8: resolve!(
                "napi_get_value_string_utf8",
                unsafe extern "C" fn(
                    napi_env,
                    napi_value,
                    *mut c_char,
                    usize,
                    *mut usize,
                ) -> napi_status
            ),
            get_value_uint32: resolve!(
                "napi_get_value_uint32",
                unsafe extern "C" fn(napi_env, napi_value, *mut u32) -> napi_status
            ),
            get_value_double: resolve!(
                "napi_get_value_double",
                unsafe extern "C" fn(napi_env, napi_value, *mut f64) -> napi_status
            ),
            create_string_utf8: resolve!(
                "napi_create_string_utf8",
                unsafe extern "C" fn(
                    napi_env,
                    *const c_char,
                    usize,
                    *mut napi_value,
                ) -> napi_status
            ),
            create_uint32: resolve!(
                "napi_create_uint32",
                unsafe extern "C" fn(napi_env, u32, *mut napi_value) -> napi_status
            ),
            create_double: resolve!(
                "napi_create_double",
                unsafe extern "C" fn(napi_env, f64, *mut napi_value) -> napi_status
            ),
            get_boolean: resolve!(
                "napi_get_boolean",
                unsafe extern "C" fn(napi_env, bool, *mut napi_value) -> napi_status
            ),
            get_null: resolve!(
                "napi_get_null",
                unsafe extern "C" fn(napi_env, *mut napi_value) -> napi_status
            ),
            get_undefined: resolve!(
                "napi_get_undefined",
                unsafe extern "C" fn(napi_env, *mut napi_value) -> napi_status
            ),
            create_object: resolve!(
                "napi_create_object",
                unsafe extern "C" fn(napi_env, *mut napi_value) -> napi_status
            ),
            set_named_property: resolve!(
                "napi_set_named_property",
                unsafe extern "C" fn(
                    napi_env,
                    napi_value,
                    *const c_char,
                    napi_value,
                ) -> napi_status
            ),
            create_array_with_length: resolve!(
                "napi_create_array_with_length",
                unsafe extern "C" fn(napi_env, usize, *mut napi_value) -> napi_status
            ),
            set_element: resolve!(
                "napi_set_element",
                unsafe extern "C" fn(napi_env, napi_value, u32, napi_value) -> napi_status
            ),
            create_buffer_copy: resolve!(
                "napi_create_buffer_copy",
                unsafe extern "C" fn(
                    napi_env,
                    usize,
                    *const c_void,
                    *mut *mut c_void,
                    *mut napi_value,
                ) -> napi_status
            ),
            throw_error: resolve!(
                "napi_throw_error",
                unsafe extern "C" fn(napi_env, *const c_char, *const c_char) -> napi_status
            ),
        }
    })
}

pub unsafe fn get_args<const N: usize>(
    env: napi_env,
    info: napi_callback_info,
) -> Result<([napi_value; N], usize), String> {
    let f = fns();
    let mut argc = N;
    let mut argv = [std::ptr::null_mut(); N];
    let st = unsafe {
        (f.get_cb_info)(
            env,
            info,
            &mut argc,
            argv.as_mut_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if st != NAPI_OK {
        return Err("napi_get_cb_info failed".to_owned());
    }
    Ok((argv, argc))
}

pub unsafe fn read_string(env: napi_env, val: napi_value) -> Result<String, String> {
    let f = fns();
    let mut len = 0usize;
    let st = unsafe { (f.get_value_string_utf8)(env, val, std::ptr::null_mut(), 0, &mut len) };
    if st != NAPI_OK {
        return Err("expected string argument".to_owned());
    }
    let mut buf = vec![0u8; len + 1];
    let mut copied = 0usize;
    let st = unsafe {
        (f.get_value_string_utf8)(env, val, buf.as_mut_ptr().cast(), buf.len(), &mut copied)
    };
    if st != NAPI_OK {
        return Err("failed to read string argument".to_owned());
    }
    buf.truncate(copied);
    String::from_utf8(buf).map_err(|_| "invalid utf-8 string".to_owned())
}

pub unsafe fn read_u32(env: napi_env, val: napi_value) -> Result<u32, String> {
    let mut out = 0u32;
    let st = unsafe { (fns().get_value_uint32)(env, val, &mut out) };
    if st != NAPI_OK {
        return Err("expected uint32 argument".to_owned());
    }
    Ok(out)
}

pub unsafe fn read_u64(env: napi_env, val: napi_value) -> Result<u64, String> {
    let mut out = 0f64;
    let st = unsafe { (fns().get_value_double)(env, val, &mut out) };
    if st != NAPI_OK || !out.is_finite() || out < 0.0 {
        return Err("expected non-negative number argument".to_owned());
    }
    Ok(out as u64)
}

pub unsafe fn make_string(env: napi_env, s: &str) -> napi_value {
    let mut out = std::ptr::null_mut();
    unsafe { (fns().create_string_utf8)(env, s.as_ptr().cast(), s.len(), &mut out) };
    out
}

pub unsafe fn make_bool(env: napi_env, b: bool) -> napi_value {
    let mut out = std::ptr::null_mut();
    unsafe { (fns().get_boolean)(env, b, &mut out) };
    out
}

pub unsafe fn make_null(env: napi_env) -> napi_value {
    let mut out = std::ptr::null_mut();
    unsafe { (fns().get_null)(env, &mut out) };
    out
}

pub unsafe fn make_undefined(env: napi_env) -> napi_value {
    let mut out = std::ptr::null_mut();
    unsafe { (fns().get_undefined)(env, &mut out) };
    out
}

pub unsafe fn make_u32(env: napi_env, v: u32) -> napi_value {
    let mut out = std::ptr::null_mut();
    unsafe { (fns().create_uint32)(env, v, &mut out) };
    out
}

pub unsafe fn make_f64(env: napi_env, v: f64) -> napi_value {
    let mut out = std::ptr::null_mut();
    unsafe { (fns().create_double)(env, v, &mut out) };
    out
}

pub unsafe fn make_buffer(env: napi_env, bytes: &[u8]) -> napi_value {
    let mut out = std::ptr::null_mut();
    let mut data_ptr = std::ptr::null_mut();
    unsafe {
        (fns().create_buffer_copy)(
            env,
            bytes.len(),
            bytes.as_ptr().cast(),
            &mut data_ptr,
            &mut out,
        )
    };
    out
}

pub unsafe fn make_object(env: napi_env) -> napi_value {
    let mut out = std::ptr::null_mut();
    unsafe { (fns().create_object)(env, &mut out) };
    out
}

pub unsafe fn set_prop(env: napi_env, obj: napi_value, name: &CStr, val: napi_value) {
    unsafe { (fns().set_named_property)(env, obj, name.as_ptr(), val) };
}

pub unsafe fn throw(env: napi_env, msg: &str) -> napi_value {
    let clean = msg.replace('\0', " ");
    let mut c_bytes = clean.into_bytes();
    c_bytes.push(0);
    unsafe { (fns().throw_error)(env, std::ptr::null(), c_bytes.as_ptr().cast()) };
    std::ptr::null_mut()
}
