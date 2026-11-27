// 密封 Agent Core 虚拟文件系统与模块钩子运行时（ADR 0028 M4）。
// 本文件由 scripts/seal-core.mjs 密封进 core.dat（路径为 __primus_vfs__.cjs），
// 不以明文形式出现在安装目录，由 boot.mjs 解密后在主线程与每个 Worker Thread 中执行。
//
// 兼容要求：
// - 仅拦截 coreRoot 内且存在于 core.dat 中的路径（existsSync(<coreRoot>/src) 必须返回 false）；
// - 保留 fs.readFileSync 可写/可配置（兼容 photon-node WASM 初始化时的临时补丁）；
// - 同时挂载 fs、fs/promises、module.syncBuiltinESMExports()、module.registerHooks 与 Module._resolveFilename
//   （确保 ESM import、CJS require、createRequire.resolve("quickjs-wasi/quickjs.wasm")、jiti 与 Worker Threads 全部畅通）；
// - 向第一方子 Agent 扩展暴露不可枚举的 globalThis[Symbol.for("primus.sealed.subagentPipe")]，
//   在 native 模式下 32 字节主密钥全程不进入 V8 JS 堆。
"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const Module = require("node:module");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");

const SUBAGENT_PIPE_SYMBOL = Symbol.for("primus.sealed.subagentPipe");
const INSTALLED_SYMBOL = Symbol.for("primus.sealed.vfsInstalled");

function makeFsError(code, syscall, filePath, msg) {
  const err = new Error(`${code}: ${msg}, ${syscall} '${filePath}'`);
  err.code = code;
  err.syscall = syscall;
  err.path = filePath;
  err.errno = code === "ENOENT" ? -2 : code === "EISDIR" ? -21 : code === "ENOTDIR" ? -20 : -13;
  return err;
}

function makeStats(st) {
  const mtimeMs = Number(st.mtimeMs || 0);
  const mtime = new Date(mtimeMs);
  const mode = st.isDirectory ? 0o040555 : 0o100444;
  return {
    dev: 0,
    mode,
    nlink: 1,
    uid: 0,
    gid: 0,
    rdev: 0,
    blksize: 4096,
    ino: 0,
    size: Number(st.size || 0),
    blocks: Math.ceil(Number(st.size || 0) / 512),
    atimeMs: mtimeMs,
    mtimeMs,
    ctimeMs: mtimeMs,
    birthtimeMs: mtimeMs,
    atime: mtime,
    mtime,
    ctime: mtime,
    birthtime: mtime,
    isFile: () => Boolean(st.isFile),
    isDirectory: () => Boolean(st.isDirectory),
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  };
}

function makeDirent(name, parentPath, isDir) {
  return {
    name,
    parentPath,
    path: parentPath,
    isFile: () => !isDir,
    isDirectory: () => isDir,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  };
}

/**
 * 安装虚拟文件系统与模块钩子。
 * @param {{
 *   coreRoot: string,
 *   vfs: {
 *     has(rel: string): boolean,
 *     isDir(rel: string): boolean,
 *     stat(rel: string): { size: number, isFile: boolean, isDirectory: boolean, mtimeMs: number } | null,
 *     readdir(rel: string): string[] | null,
 *     read(rel: string): Buffer | null,
 *     createChildPipe?: () => { id: number, pipeName: string },
 *     armChildPipe?: (id: number, pid: number) => boolean,
 *     cancelChildPipe?: (id: number) => void,
 *   }
 * }} params
 */
module.exports = function installSealedVfs({ coreRoot, vfs }) {
  if (globalThis[INSTALLED_SYMBOL]) return;
  Object.defineProperty(globalThis, INSTALLED_SYMBOL, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  });

  const isWin = process.platform === "win32";
  const origRealpathSync = fs.realpathSync;
  const resolvedRoot = path.resolve(coreRoot);
  let realCoreRoot = resolvedRoot;
  try {
    realCoreRoot = origRealpathSync(resolvedRoot);
  } catch {
    // 目录尚未标准化时回退 resolvedRoot
  }
  const cmpRoots = Array.from(new Set([resolvedRoot, realCoreRoot])).map((r) => {
    const clean = r.replace(/[\\/]+$/, "");
    return isWin ? clean.toLowerCase() : clean;
  });

  /** 把任意 fs 路径参数转成相对 coreRoot 的 POSIX 路径；不在 coreRoot 内返回 null */
  function toVirtualRel(input) {
    if (input == null || typeof input === "number") return null;
    let p;
    if (typeof input === "string") {
      if (input.startsWith("file://")) {
        try {
          p = fileURLToPath(input);
        } catch {
          return null;
        }
      } else {
        p = input;
      }
    } else if (Buffer.isBuffer(input)) {
      p = input.toString("utf8");
    } else if (input instanceof URL) {
      if (input.protocol !== "file:") return null;
      try {
        p = fileURLToPath(input);
      } catch {
        return null;
      }
    } else {
      return null;
    }

    const abs = path.resolve(p);
    const cmpAbs = isWin ? abs.toLowerCase() : abs;
    for (const rootCmp of cmpRoots) {
      if (cmpAbs === rootCmp) return "";
      if (cmpAbs.startsWith(`${rootCmp}${path.sep}`)) {
        const sub = abs.slice(rootCmp.length + 1);
        return sub
          .split(/[\\/]+/)
          .filter(Boolean)
          .join("/");
      }
    }
    return null;
  }

  function virtualFullPath(rel) {
    return rel ? path.join(realCoreRoot, ...rel.split("/")) : realCoreRoot;
  }

  function decodeBuffer(buf, options) {
    if (!options) return buf;
    const enc = typeof options === "string" ? options : options.encoding;
    return enc ? buf.toString(enc) : buf;
  }

  function readVirtualFile(rel, origPath, options) {
    if (vfs.isDir(rel)) {
      throw makeFsError("EISDIR", "read", String(origPath), "illegal operation on a directory");
    }
    const buf = vfs.read(rel);
    if (!buf) {
      throw makeFsError("ENOENT", "open", String(origPath), "no such file or directory");
    }
    return decodeBuffer(buf, options);
  }

  function readVirtualDir(rel, origPath, options) {
    const names = vfs.readdir(rel);
    if (!names) {
      if (vfs.has(rel)) {
        throw makeFsError("ENOTDIR", "scandir", String(origPath), "not a directory");
      }
      throw makeFsError("ENOENT", "scandir", String(origPath), "no such file or directory");
    }
    const withFileTypes = Boolean(options && typeof options === "object" && options.withFileTypes);
    const recursive = Boolean(options && typeof options === "object" && options.recursive);
    const baseFull = virtualFullPath(rel);

    if (!recursive) {
      if (!withFileTypes) return [...names];
      return names.map((name) => {
        const childRel = rel ? `${rel}/${name}` : name;
        return makeDirent(name, baseFull, vfs.isDir(childRel));
      });
    }

    const collected = [];
    const walk = (curRel, prefix) => {
      const list = vfs.readdir(curRel) || [];
      const curParent = virtualFullPath(curRel);
      for (const name of list) {
        const childRel = curRel ? `${curRel}/${name}` : name;
        const entryName = prefix ? path.join(prefix, name) : name;
        const isDir = vfs.isDir(childRel);
        if (withFileTypes) {
          collected.push(makeDirent(name, curParent, isDir));
        } else {
          collected.push(entryName);
        }
        if (isDir) walk(childRel, entryName);
      }
    };
    walk(rel, "");
    return collected;
  }

  // -------------------- 1. 挂接 node:fs 与 node:fs/promises --------------------
  const orig = {
    existsSync: fs.existsSync,
    statSync: fs.statSync,
    lstatSync: fs.lstatSync,
    realpathSync: fs.realpathSync,
    realpathSyncNative: fs.realpathSync.native,
    accessSync: fs.accessSync,
    readFileSync: fs.readFileSync,
    readdirSync: fs.readdirSync,
    stat: fs.stat,
    lstat: fs.lstat,
    realpath: fs.realpath,
    access: fs.access,
    readFile: fs.readFile,
    readdir: fs.readdir,
    pStat: fsp.stat,
    pLstat: fsp.lstat,
    pRealpath: fsp.realpath,
    pAccess: fsp.access,
    pReadFile: fsp.readFile,
    pReaddir: fsp.readdir,
  };

  fs.existsSync = function existsSync(p) {
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.has(rel)) return true;
    return orig.existsSync.call(fs, p);
  };

  fs.statSync = function statSync(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null) {
      const st = vfs.stat(rel);
      if (st) return makeStats(st);
    }
    return orig.statSync.call(fs, p, options);
  };

  fs.lstatSync = function lstatSync(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null) {
      const st = vfs.stat(rel);
      if (st) return makeStats(st);
    }
    return orig.lstatSync.call(fs, p, options);
  };

  const patchedRealpathSync = function realpathSync(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.has(rel)) {
      const out = virtualFullPath(rel);
      if (options === "buffer" || (options && options.encoding === "buffer")) {
        return Buffer.from(out, "utf8");
      }
      return out;
    }
    return orig.realpathSync.call(fs, p, options);
  };
  patchedRealpathSync.native = function realpathSyncNative(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.has(rel)) {
      const out = virtualFullPath(rel);
      if (options === "buffer" || (options && options.encoding === "buffer")) {
        return Buffer.from(out, "utf8");
      }
      return out;
    }
    return orig.realpathSyncNative.call(fs, p, options);
  };
  fs.realpathSync = patchedRealpathSync;

  fs.accessSync = function accessSync(p, mode) {
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.has(rel)) {
      if (typeof mode === "number" && (mode & fs.constants.W_OK) !== 0) {
        throw makeFsError("EACCES", "access", String(p), "permission denied");
      }
      return;
    }
    return orig.accessSync.call(fs, p, mode);
  };

  // 注意：保持 fs.readFileSync 可写/可配置（photon.ts 初始化 WASM 时会临时包一层）
  fs.readFileSync = function readFileSync(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.has(rel)) {
      return readVirtualFile(rel, p, options);
    }
    return orig.readFileSync.call(fs, p, options);
  };

  fs.readdirSync = function readdirSync(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.isDir(rel)) {
      return readVirtualDir(rel, p, options);
    }
    return orig.readdirSync.call(fs, p, options);
  };

  fs.readFile = function readFile(p, options, cb) {
    const callback = typeof options === "function" ? options : cb;
    const opts = typeof options === "function" ? undefined : options;
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.has(rel)) {
      queueMicrotask(() => {
        try {
          callback(null, readVirtualFile(rel, p, opts));
        } catch (err) {
          callback(err);
        }
      });
      return;
    }
    return typeof options === "function"
      ? orig.readFile.call(fs, p, options)
      : orig.readFile.call(fs, p, options, cb);
  };

  fs.stat = function stat(p, options, cb) {
    const callback = typeof options === "function" ? options : cb;
    const rel = toVirtualRel(p);
    if (rel !== null) {
      const st = vfs.stat(rel);
      if (st) {
        queueMicrotask(() => callback(null, makeStats(st)));
        return;
      }
    }
    return typeof options === "function"
      ? orig.stat.call(fs, p, options)
      : orig.stat.call(fs, p, options, cb);
  };

  fs.lstat = function lstat(p, options, cb) {
    const callback = typeof options === "function" ? options : cb;
    const rel = toVirtualRel(p);
    if (rel !== null) {
      const st = vfs.stat(rel);
      if (st) {
        queueMicrotask(() => callback(null, makeStats(st)));
        return;
      }
    }
    return typeof options === "function"
      ? orig.lstat.call(fs, p, options)
      : orig.lstat.call(fs, p, options, cb);
  };

  fs.realpath = function realpath(p, options, cb) {
    const callback = typeof options === "function" ? options : cb;
    const opts = typeof options === "function" ? undefined : options;
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.has(rel)) {
      const out = virtualFullPath(rel);
      const val =
        opts === "buffer" || (opts && opts.encoding === "buffer") ? Buffer.from(out, "utf8") : out;
      queueMicrotask(() => callback(null, val));
      return;
    }
    return typeof options === "function"
      ? orig.realpath.call(fs, p, options)
      : orig.realpath.call(fs, p, options, cb);
  };
  fs.realpath.native = fs.realpath;

  fs.access = function access(p, mode, cb) {
    const callback = typeof mode === "function" ? mode : cb;
    const m = typeof mode === "function" ? undefined : mode;
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.has(rel)) {
      queueMicrotask(() => {
        if (typeof m === "number" && (m & fs.constants.W_OK) !== 0) {
          callback(makeFsError("EACCES", "access", String(p), "permission denied"));
        } else {
          callback(null);
        }
      });
      return;
    }
    return typeof mode === "function"
      ? orig.access.call(fs, p, mode)
      : orig.access.call(fs, p, mode, cb);
  };

  fs.readdir = function readdir(p, options, cb) {
    const callback = typeof options === "function" ? options : cb;
    const opts = typeof options === "function" ? undefined : options;
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.isDir(rel)) {
      queueMicrotask(() => {
        try {
          callback(null, readVirtualDir(rel, p, opts));
        } catch (err) {
          callback(err);
        }
      });
      return;
    }
    return typeof options === "function"
      ? orig.readdir.call(fs, p, options)
      : orig.readdir.call(fs, p, options, cb);
  };

  fsp.readFile = async function readFile(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.has(rel)) return readVirtualFile(rel, p, options);
    return orig.pReadFile.call(fsp, p, options);
  };

  fsp.stat = async function stat(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null) {
      const st = vfs.stat(rel);
      if (st) return makeStats(st);
    }
    return orig.pStat.call(fsp, p, options);
  };

  fsp.lstat = async function lstat(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null) {
      const st = vfs.stat(rel);
      if (st) return makeStats(st);
    }
    return orig.pLstat.call(fsp, p, options);
  };

  fsp.realpath = async function realpath(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.has(rel)) {
      const out = virtualFullPath(rel);
      if (options === "buffer" || (options && options.encoding === "buffer")) {
        return Buffer.from(out, "utf8");
      }
      return out;
    }
    return orig.pRealpath.call(fsp, p, options);
  };

  fsp.access = async function access(p, mode) {
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.has(rel)) {
      if (typeof mode === "number" && (mode & fs.constants.W_OK) !== 0) {
        throw makeFsError("EACCES", "access", String(p), "permission denied");
      }
      return;
    }
    return orig.pAccess.call(fsp, p, mode);
  };

  fsp.readdir = async function readdir(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null && vfs.isDir(rel)) return readVirtualDir(rel, p, options);
    return orig.pReaddir.call(fsp, p, options);
  };

  if (typeof Module.syncBuiltinESMExports === "function") {
    Module.syncBuiltinESMExports();
  }

  // -------------------- 2. 虚拟包解析（支持 exports / main / 后缀补全） --------------------
  const pkgJsonCache = new Map();

  function readVirtualPkgJson(dirRel) {
    const key = dirRel ? `${dirRel}/package.json` : "package.json";
    if (pkgJsonCache.has(key)) return pkgJsonCache.get(key);
    let parsed = null;
    if (vfs.has(key) && !vfs.isDir(key)) {
      try {
        parsed = JSON.parse(vfs.read(key).toString("utf8"));
      } catch {
        parsed = null;
      }
    }
    pkgJsonCache.set(key, parsed);
    return parsed;
  }

  function detectFormat(rel) {
    if (rel.endsWith(".mjs")) return "module";
    if (rel.endsWith(".cjs")) return "commonjs";
    if (rel.endsWith(".json")) return "json";
    if (rel.endsWith(".wasm")) return "wasm";
    // 沿目录向上查找最近的 package.json 中的 "type"
    let cur = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    while (true) {
      const pkg = readVirtualPkgJson(cur);
      if (pkg && typeof pkg.type === "string") {
        return pkg.type === "module" ? "module" : "commonjs";
      }
      if (!cur) break;
      cur = cur.includes("/") ? cur.slice(0, cur.lastIndexOf("/")) : "";
    }
    return "commonjs";
  }

  function resolveExportTarget(target, conditions) {
    if (typeof target === "string") return target;
    if (Array.isArray(target)) {
      for (const item of target) {
        const hit = resolveExportTarget(item, conditions);
        if (hit) return hit;
      }
      return null;
    }
    if (target && typeof target === "object") {
      for (const key of Object.keys(target)) {
        if (conditions.includes(key)) {
          const hit = resolveExportTarget(target[key], conditions);
          if (hit) return hit;
        }
      }
    }
    return null;
  }

  function matchExportsField(exportsField, subpath, conditions) {
    if (typeof exportsField === "string") {
      return subpath === "." ? exportsField : null;
    }
    if (!exportsField || typeof exportsField !== "object") return null;
    const keys = Object.keys(exportsField);
    if (keys.length === 0) return null;
    // 无子路径键（直接条件对象）
    if (!keys[0].startsWith(".")) {
      return subpath === "." ? resolveExportTarget(exportsField, conditions) : null;
    }
    if (Object.hasOwn(exportsField, subpath)) {
      return resolveExportTarget(exportsField[subpath], conditions);
    }
    // 简单通配符匹配（如 "./*"）
    for (const pattern of keys) {
      const star = pattern.indexOf("*");
      if (star === -1) continue;
      const prefix = pattern.slice(0, star);
      const suffix = pattern.slice(star + 1);
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
        const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
        const rawTarget = resolveExportTarget(exportsField[pattern], conditions);
        if (rawTarget) return rawTarget.replaceAll("*", matched);
      }
    }
    return null;
  }

  function resolveFileOrDir(baseRel, isEsm) {
    const clean = baseRel.replace(/^\/+/, "").replace(/\/+$/, "");
    if (clean && vfs.has(clean) && !vfs.isDir(clean)) return clean;
    if (!isEsm) {
      for (const ext of [".js", ".cjs", ".json", ".mjs"]) {
        const cand = `${clean}${ext}`;
        if (vfs.has(cand) && !vfs.isDir(cand)) return cand;
      }
    }
    if (vfs.isDir(clean)) {
      const pkg = readVirtualPkgJson(clean);
      if (pkg && typeof pkg.main === "string") {
        const mainRel = path.posix.normalize(path.posix.join(clean, pkg.main));
        const hit = resolveFileOrDir(mainRel, false);
        if (hit) return hit;
      }
      for (const idx of ["index.js", "index.cjs", "index.json", "index.mjs"]) {
        const cand = clean ? `${clean}/${idx}` : idx;
        if (vfs.has(cand) && !vfs.isDir(cand)) return cand;
      }
    }
    return null;
  }

  function parseBareSpecifier(spec) {
    if (spec.startsWith("@")) {
      const parts = spec.split("/");
      if (parts.length < 2) return null;
      const pkgName = `${parts[0]}/${parts[1]}`;
      const subpath = parts.length > 2 ? `./${parts.slice(2).join("/")}` : ".";
      return { pkgName, subpath };
    }
    const slash = spec.indexOf("/");
    if (slash === -1) return { pkgName: spec, subpath: "." };
    return { pkgName: spec.slice(0, slash), subpath: `./${spec.slice(slash + 1)}` };
  }

  function resolveBareFromVirtual(spec, parentRel, conditions, isEsm) {
    const parsed = parseBareSpecifier(spec);
    if (!parsed) return null;
    // 从 parentRel 所在目录逐级向上查找 node_modules，直到 coreRoot
    const searchDirs = [];
    let cur = parentRel
      ? parentRel.includes("/")
        ? parentRel.slice(0, parentRel.lastIndexOf("/"))
        : ""
      : "";
    while (true) {
      searchDirs.push(
        cur ? `${cur}/node_modules/${parsed.pkgName}` : `node_modules/${parsed.pkgName}`,
      );
      if (!cur) break;
      cur = cur.includes("/") ? cur.slice(0, cur.lastIndexOf("/")) : "";
    }

    for (const pkgDir of searchDirs) {
      if (!vfs.isDir(pkgDir)) continue;
      const pkg = readVirtualPkgJson(pkgDir);
      if (pkg?.exports) {
        const mapped = matchExportsField(pkg.exports, parsed.subpath, conditions);
        if (mapped) {
          const targetRel = path.posix.normalize(path.posix.join(pkgDir, mapped));
          const hit = resolveFileOrDir(targetRel, isEsm);
          if (hit) return hit;
        }
      }
      if (parsed.subpath === ".") {
        if (pkg && typeof pkg.main === "string") {
          const mainRel = path.posix.normalize(path.posix.join(pkgDir, pkg.main));
          const hit = resolveFileOrDir(mainRel, false);
          if (hit) return hit;
        }
        const hit = resolveFileOrDir(pkgDir, false);
        if (hit) return hit;
      } else {
        const subRel = path.posix.normalize(path.posix.join(pkgDir, parsed.subpath));
        const hit = resolveFileOrDir(subRel, isEsm);
        if (hit) return hit;
      }
    }
    return null;
  }

  // -------------------- 3. 挂接 CJS Module._resolveFilename --------------------
  const origResolveFilename = Module._resolveFilename;
  Module._resolveFilename = function _resolveFilename(request, parent, isMain, options) {
    if (typeof request === "string" && !Module.isBuiltin(request)) {
      const parentFilename = parent && typeof parent.filename === "string" ? parent.filename : null;
      const parentRel = parentFilename ? toVirtualRel(parentFilename) : null;

      // 绝对路径或 file: URL
      if (path.isAbsolute(request) || request.startsWith("file://")) {
        const reqRel = toVirtualRel(request);
        if (reqRel !== null) {
          const hit = resolveFileOrDir(reqRel, false);
          if (hit) return virtualFullPath(hit);
        }
      } else if (
        request.startsWith("./") ||
        request.startsWith("../") ||
        request === "." ||
        request === ".."
      ) {
        if (parentRel !== null) {
          const parentDir = parentRel.includes("/")
            ? parentRel.slice(0, parentRel.lastIndexOf("/"))
            : "";
          const joined = path.posix.normalize(parentDir ? `${parentDir}/${request}` : request);
          if (!joined.startsWith("..")) {
            const hit = resolveFileOrDir(joined, false);
            if (hit) return virtualFullPath(hit);
          }
        }
      } else if (parentRel !== null) {
        // 裸包名（如 jiti / photon-node / quickjs-wasi/quickjs.wasm）
        const hit = resolveBareFromVirtual(
          request,
          parentRel,
          ["node", "require", "default"],
          false,
        );
        if (hit) return virtualFullPath(hit);
      }
    }
    return origResolveFilename.call(this, request, parent, isMain, options);
  };

  // -------------------- 4. 挂接 Node ESM module.registerHooks --------------------
  if (typeof Module.registerHooks === "function") {
    Module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          typeof specifier === "string" &&
          !Module.isBuiltin(specifier) &&
          !specifier.startsWith("data:") &&
          !specifier.startsWith("node:")
        ) {
          const parentRel = context.parentURL ? toVirtualRel(context.parentURL) : null;

          // 1) file: URL 或绝对路径（包括主入口 rpc-entry.js、-e extensions/primus-bundle.js、Worker URL）
          if (specifier.startsWith("file://") || path.isAbsolute(specifier)) {
            const reqRel = toVirtualRel(specifier);
            if (reqRel !== null) {
              const hit = resolveFileOrDir(reqRel, true) || resolveFileOrDir(reqRel, false);
              if (hit) {
                return {
                  url: pathToFileURL(virtualFullPath(hit)).href,
                  shortCircuit: true,
                  format: detectFormat(hit),
                };
              }
            }
          } else if (
            parentRel !== null &&
            (specifier.startsWith("./") || specifier.startsWith("../"))
          ) {
            // 2) 虚拟模块内的相对导入
            const parentDir = parentRel.includes("/")
              ? parentRel.slice(0, parentRel.lastIndexOf("/"))
              : "";
            const joined = path.posix.normalize(
              parentDir ? `${parentDir}/${specifier}` : specifier,
            );
            if (!joined.startsWith("..")) {
              const hit = resolveFileOrDir(joined, true) || resolveFileOrDir(joined, false);
              if (hit) {
                return {
                  url: pathToFileURL(virtualFullPath(hit)).href,
                  shortCircuit: true,
                  format: detectFormat(hit),
                };
              }
            }
          } else if (parentRel !== null) {
            // 3) 虚拟模块内的裸包导入（@silvia-odwyer/photon-node、jiti 等）
            const hit = resolveBareFromVirtual(
              specifier,
              parentRel,
              ["node", "import", "default"],
              true,
            );
            if (hit) {
              return {
                url: pathToFileURL(virtualFullPath(hit)).href,
                shortCircuit: true,
                format: detectFormat(hit),
              };
            }
          }
        }
        return nextResolve(specifier, context);
      },

      load(url, context, nextLoad) {
        if (typeof url === "string" && url.startsWith("file://")) {
          const rel = toVirtualRel(url);
          if (rel !== null && vfs.has(rel) && !vfs.isDir(rel)) {
            const format = context.format || detectFormat(rel);
            const buf = vfs.read(rel);
            if (buf) {
              return {
                format,
                source: format === "wasm" ? new Uint8Array(buf) : buf,
                shortCircuit: true,
              };
            }
          }
        }
        return nextLoad(url, context);
      },
    });
  }

  // -------------------- 5. 暴露子 Agent 密钥管道桥（不泄露密钥本身） --------------------
  if (typeof vfs.createChildPipe === "function" && typeof vfs.armChildPipe === "function") {
    Object.defineProperty(globalThis, SUBAGENT_PIPE_SYMBOL, {
      value: Object.freeze({
        create: () => vfs.createChildPipe(),
        arm: (id, pid) => vfs.armChildPipe(id, pid),
        cancel: (id) =>
          typeof vfs.cancelChildPipe === "function" ? vfs.cancelChildPipe(id) : undefined,
      }),
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
};
