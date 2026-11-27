// 密封 Agent Core 虚拟文件系统与模块钩子运行时（ADR 0028 M4）。
// 本文件由 scripts/seal-core.mjs 密封进 core.dat（路径为 __primus_vfs__.cjs），
// 不以明文形式出现在安装目录，由 boot.mjs 解密后在主线程与每个 Worker Thread 中执行。
//
// 兼容与安全要求：
// - 仅拦截 coreRoot 内且存在于 core.dat 中的路径（existsSync(<coreRoot>/src) 必须返回 false）；
// - 保留 fs.readFileSync 可写/可配置（兼容 photon-node WASM 初始化时的临时补丁）；
// - 同时挂载 fs、fs/promises、module.syncBuiltinESMExports()、module.registerHooks 与 Module._resolveFilename
//   （确保 ESM import、CJS require、双包条件导出、?query/#hash、Worker Threads 全部畅通）；
// - 密钥管道控制面（pipeCtl）绝不挂到 exports 或 globalThis，仅在闭包内构造受信任的子 Agent 启动器
//   globalThis[Symbol.for("primus.sealed.subagentLauncher")]，由启动器亲自拉起并持有子进程句柄后绑定内核级校验。
"use strict";

const childProcess = require("node:child_process");
const fs = require("node:fs");
const fsp = fs.promises;
const Module = require("node:module");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");

// 在任何 Core 或扩展代码执行前捕获原生 spawn，防止后续代码篡改 child_process.spawn 伪造 PID
const origChildSpawn = childProcess.spawn;

const SUBAGENT_LAUNCHER_SYMBOL = Symbol.for("primus.sealed.subagentLauncher");
const INSTALLED_SYMBOL = Symbol.for("primus.sealed.vfsInstalled");

const WRITE_OPEN_MASK =
  (fs.constants.O_WRONLY || 1) |
  (fs.constants.O_RDWR || 2) |
  (fs.constants.O_CREAT || 64) |
  (fs.constants.O_TRUNC || 512) |
  (fs.constants.O_APPEND || 1024);

function makeFsError(code, syscall, filePath, msg) {
  const err = new Error(`${code}: ${msg}, ${syscall} '${filePath}'`);
  err.code = code;
  err.syscall = syscall;
  err.path = filePath;
  err.errno = code === "ENOENT" ? -2 : code === "EISDIR" ? -21 : code === "ENOTDIR" ? -20 : -13;
  return err;
}

function isWriteOpenFlag(flag) {
  if (flag === undefined || flag === null) return false;
  if (typeof flag === "number") {
    return (flag & WRITE_OPEN_MASK) !== 0;
  }
  if (typeof flag === "string") {
    return flag.includes("+") || flag.includes("w") || flag.includes("a");
  }
  return false;
}

function makeStats(st, options) {
  const useBigInt = Boolean(options && typeof options === "object" && options.bigint);
  const sizeNum = Number(st.size || 0);
  const blocksNum = Math.ceil(sizeNum / 512);
  const mtimeMsNum = Math.trunc(Number(st.mtimeMs || 0));
  const mtime = new Date(mtimeMsNum);
  const modeNum = st.isDirectory ? 0o040555 : 0o100444;
  const methods = {
    isFile: () => Boolean(st.isFile),
    isDirectory: () => Boolean(st.isDirectory),
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  };
  if (useBigInt) {
    const msBig = BigInt(mtimeMsNum);
    const nsBig = msBig * 1000000n;
    return {
      dev: 0n,
      mode: BigInt(modeNum),
      nlink: 1n,
      uid: 0n,
      gid: 0n,
      rdev: 0n,
      blksize: 4096n,
      ino: 0n,
      size: BigInt(sizeNum),
      blocks: BigInt(blocksNum),
      atimeMs: msBig,
      mtimeMs: msBig,
      ctimeMs: msBig,
      birthtimeMs: msBig,
      atimeNs: nsBig,
      mtimeNs: nsBig,
      ctimeNs: nsBig,
      birthtimeNs: nsBig,
      atime: mtime,
      mtime,
      ctime: mtime,
      birthtime: mtime,
      ...methods,
    };
  }
  return {
    dev: 0,
    mode: modeNum,
    nlink: 1,
    uid: 0,
    gid: 0,
    rdev: 0,
    blksize: 4096,
    ino: 0,
    size: sizeNum,
    blocks: blocksNum,
    atimeMs: mtimeMsNum,
    mtimeMs: mtimeMsNum,
    ctimeMs: mtimeMsNum,
    birthtimeMs: mtimeMsNum,
    atime: mtime,
    mtime,
    ctime: mtime,
    birthtime: mtime,
    ...methods,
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

function isEscapingRelativeNormalized(joined) {
  return joined === ".." || joined.startsWith("../");
}

function splitSpecifierSuffix(spec) {
  const qIdx = spec.indexOf("?");
  const hIdx = spec.indexOf("#");
  let cut = -1;
  if (qIdx !== -1 && hIdx !== -1) cut = Math.min(qIdx, hIdx);
  else if (qIdx !== -1) cut = qIdx;
  else if (hIdx !== -1) cut = hIdx;
  if (cut === -1) return { base: spec, suffix: "" };
  return { base: spec.slice(0, cut), suffix: spec.slice(cut) };
}

/**
 * 安装虚拟文件系统与模块钩子。
 */
module.exports = function installSealedVfs({ coreRoot, bootUrl, vfs, pipeCtl }) {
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
          p = fileURLToPath(new URL(input));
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
    return enc && enc !== "buffer" ? buf.toString(enc) : buf;
  }

  function encodeReaddirName(name, options) {
    const enc = typeof options === "string" ? options : options?.encoding;
    if (enc === "buffer") return Buffer.from(name, "utf8");
    if (enc && enc !== "utf8" && enc !== "utf-8") {
      return Buffer.from(name, "utf8").toString(enc);
    }
    return name;
  }

  function readVirtualFile(rel, origPath, options) {
    const flag = options && typeof options === "object" ? options.flag : undefined;
    if (isWriteOpenFlag(flag)) {
      throw makeFsError("EACCES", "open", String(origPath), "permission denied");
    }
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
      if (!withFileTypes) return names.map((n) => encodeReaddirName(n, options));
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
          collected.push(encodeReaddirName(entryName, options));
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
      if (st) return makeStats(st, options);
    }
    return orig.statSync.call(fs, p, options);
  };

  fs.lstatSync = function lstatSync(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null) {
      const st = vfs.stat(rel);
      if (st) return makeStats(st, options);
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
        let data;
        try {
          data = readVirtualFile(rel, p, opts);
        } catch (err) {
          callback(err);
          return;
        }
        callback(null, data);
      });
      return;
    }
    return typeof options === "function"
      ? orig.readFile.call(fs, p, options)
      : orig.readFile.call(fs, p, options, cb);
  };

  fs.stat = function stat(p, options, cb) {
    const callback = typeof options === "function" ? options : cb;
    const opts = typeof options === "function" ? undefined : options;
    const rel = toVirtualRel(p);
    if (rel !== null) {
      const st = vfs.stat(rel);
      if (st) {
        queueMicrotask(() => {
          let stats;
          try {
            stats = makeStats(st, opts);
          } catch (err) {
            callback(err);
            return;
          }
          callback(null, stats);
        });
        return;
      }
    }
    return typeof options === "function"
      ? orig.stat.call(fs, p, options)
      : orig.stat.call(fs, p, options, cb);
  };

  fs.lstat = function lstat(p, options, cb) {
    const callback = typeof options === "function" ? options : cb;
    const opts = typeof options === "function" ? undefined : options;
    const rel = toVirtualRel(p);
    if (rel !== null) {
      const st = vfs.stat(rel);
      if (st) {
        queueMicrotask(() => {
          let stats;
          try {
            stats = makeStats(st, opts);
          } catch (err) {
            callback(err);
            return;
          }
          callback(null, stats);
        });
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
        let entries;
        try {
          entries = readVirtualDir(rel, p, opts);
        } catch (err) {
          callback(err);
          return;
        }
        callback(null, entries);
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
      if (st) return makeStats(st, options);
    }
    return orig.pStat.call(fsp, p, options);
  };

  fsp.lstat = async function lstat(p, options) {
    const rel = toVirtualRel(p);
    if (rel !== null) {
      const st = vfs.stat(rel);
      if (st) return makeStats(st, options);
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
    // 按 Node 包作用域规则查找最近的 package.json：
    // 1) 一旦遇到最近的 package.json，未声明 "type": "module" 即为 commonjs，绝不向父包继承；
    // 2) 绝不向上跨越 node_modules 目录边界继承外层根包的 "type"。
    let cur = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    while (true) {
      if (cur === "node_modules" || cur.endsWith("/node_modules")) {
        return "commonjs";
      }
      const pkg = readVirtualPkgJson(cur);
      if (pkg !== null) {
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

  function resolveFileOrDir(baseRel, isEsm, allowPkgMain = true) {
    const clean = baseRel.replace(/^\/+/, "").replace(/\/+$/, "");
    if (clean && vfs.has(clean) && !vfs.isDir(clean)) return clean;
    if (!isEsm && clean) {
      for (const ext of [".js", ".cjs", ".json", ".mjs"]) {
        const cand = `${clean}${ext}`;
        if (vfs.has(cand) && !vfs.isDir(cand)) return cand;
      }
    }
    if (vfs.isDir(clean)) {
      if (allowPkgMain) {
        const pkg = readVirtualPkgJson(clean);
        if (pkg && typeof pkg.main === "string") {
          const mainJoined = path.posix
            .normalize(clean ? path.posix.join(clean, pkg.main) : pkg.main)
            .replace(/^\/+/, "")
            .replace(/\/+$/, "");
          const normalizedMain = mainJoined === "." ? "" : mainJoined;
          if (!isEscapingRelativeNormalized(normalizedMain)) {
            const hit =
              normalizedMain === clean
                ? resolveFileOrDir(clean, false, false)
                : resolveFileOrDir(normalizedMain, false, true);
            if (hit) return hit;
          }
        }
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
      // 包声明了 exports 时严格执行封装边界：未匹配子路径或条件时不再回退 main 或裸文件
      if (
        pkg &&
        Object.hasOwn(pkg, "exports") &&
        pkg.exports !== undefined &&
        pkg.exports !== null
      ) {
        const mapped = matchExportsField(pkg.exports, parsed.subpath, conditions);
        if (!mapped) return null;
        const targetRel = path.posix.normalize(path.posix.join(pkgDir, mapped));
        if (isEscapingRelativeNormalized(targetRel)) return null;
        return resolveFileOrDir(targetRel, isEsm);
      }
      if (parsed.subpath === ".") {
        if (pkg && typeof pkg.main === "string") {
          const mainRel = path.posix.normalize(path.posix.join(pkgDir, pkg.main));
          if (!isEscapingRelativeNormalized(mainRel)) {
            const hit = resolveFileOrDir(mainRel, false);
            if (hit) return hit;
          }
        }
        const hit = resolveFileOrDir(pkgDir, false);
        if (hit) return hit;
      } else {
        const subRel = path.posix.normalize(path.posix.join(pkgDir, parsed.subpath));
        if (!isEscapingRelativeNormalized(subRel)) {
          const hit = resolveFileOrDir(subRel, isEsm);
          if (hit) return hit;
        }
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
          if (!isEscapingRelativeNormalized(joined)) {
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

  // -------------------- 4. 挂接 Node 同步模块解析钩子 module.registerHooks --------------------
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
          const rawConds =
            Array.isArray(context.conditions) && context.conditions.length > 0
              ? context.conditions
              : ["node", "import", "default"];
          const conds = rawConds.includes("default") ? rawConds : [...rawConds, "default"];
          const isRequireCall = rawConds.includes("require") && !rawConds.includes("import");
          const isEsmResolve = !isRequireCall;

          // 1) file: URL 或绝对路径（保留 URL 上的 ?query 与 #hash）
          if (specifier.startsWith("file://")) {
            let suffix = "";
            try {
              const parsedUrl = new URL(specifier);
              suffix = `${parsedUrl.search}${parsedUrl.hash}`;
            } catch {}
            const reqRel = toVirtualRel(specifier);
            if (reqRel !== null) {
              const hit = resolveFileOrDir(reqRel, isEsmResolve) || resolveFileOrDir(reqRel, false);
              if (hit) {
                return {
                  url: `${pathToFileURL(virtualFullPath(hit)).href}${suffix}`,
                  shortCircuit: true,
                  format: detectFormat(hit),
                };
              }
            }
          } else if (path.isAbsolute(specifier)) {
            const { base, suffix } = splitSpecifierSuffix(specifier);
            const reqRel = toVirtualRel(base);
            if (reqRel !== null) {
              const hit = resolveFileOrDir(reqRel, isEsmResolve) || resolveFileOrDir(reqRel, false);
              if (hit) {
                return {
                  url: `${pathToFileURL(virtualFullPath(hit)).href}${suffix}`,
                  shortCircuit: true,
                  format: detectFormat(hit),
                };
              }
            }
          } else if (
            parentRel !== null &&
            (specifier.startsWith("./") ||
              specifier.startsWith("../") ||
              specifier === "." ||
              specifier === "..")
          ) {
            // 2) 虚拟模块内的相对导入（先剥离 ?query / #hash 查找归档，再把后缀拼回目标 URL）
            const { base, suffix } = splitSpecifierSuffix(specifier);
            const parentDir = parentRel.includes("/")
              ? parentRel.slice(0, parentRel.lastIndexOf("/"))
              : "";
            const joined = path.posix.normalize(parentDir ? `${parentDir}/${base}` : base);
            if (!isEscapingRelativeNormalized(joined)) {
              const hit = resolveFileOrDir(joined, isEsmResolve) || resolveFileOrDir(joined, false);
              if (hit) {
                return {
                  url: `${pathToFileURL(virtualFullPath(hit)).href}${suffix}`,
                  shortCircuit: true,
                  format: detectFormat(hit),
                };
              }
            }
          } else if (parentRel !== null) {
            // 3) 虚拟模块内的裸包导入（使用调用方真实的 context.conditions，区分 import 与 require）
            const { base, suffix } = splitSpecifierSuffix(specifier);
            const hit = resolveBareFromVirtual(base, parentRel, conds, isEsmResolve);
            if (hit) {
              return {
                url: `${pathToFileURL(virtualFullPath(hit)).href}${suffix}`,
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

  // -------------------- 5. 受信任的子 Agent 启动器（绝不向外部暴露任意 PID 绑定接口） --------------------
  if (
    pipeCtl &&
    typeof pipeCtl.createChildPipe === "function" &&
    typeof pipeCtl.bindVerifiedChild === "function" &&
    typeof bootUrl === "string" &&
    bootUrl.startsWith("file://")
  ) {
    const cancelSlot = async (id) => {
      try {
        if (typeof pipeCtl.cancelChildPipe === "function") {
          await pipeCtl.cancelChildPipe(id);
        }
      } catch {}
    };

    const trustedSpawn = async (command, args, options = {}) => {
      if (command !== process.execPath) {
        throw new Error("密封子 Agent 只允许使用当前内置 Node 运行时启动");
      }
      if (
        !Array.isArray(args) ||
        args.length < 3 ||
        args[0] !== "--import" ||
        args[1] !== bootUrl ||
        toVirtualRel(args[2]) !== "rpc-entry.js"
      ) {
        throw new Error("密封子 Agent 启动参数未通过引导模块或入口白名单校验");
      }

      const rawEnv = options && typeof options === "object" && options.env ? options.env : {};
      const tmpCandidate = rawEnv.TMP || rawEnv.TEMP || process.env.TMP || process.env.TEMP || "";
      const slot = await pipeCtl.createChildPipe(tmpCandidate);

      const childEnv = {};
      for (const [k, v] of Object.entries(rawEnv)) {
        if (v !== undefined) childEnv[k] = String(v);
      }
      delete childEnv.NODE_OPTIONS;
      delete childEnv.PRIMUS_SEALED_IPC_URL;
      delete childEnv.PRIMUS_SEALED_IPC_TOKEN;
      childEnv.PRIMUS_CORE_PIPE = slot.pipeName;

      let child;
      try {
        child = origChildSpawn(command, [...args], {
          cwd: options.cwd,
          env: childEnv,
          stdio: options.stdio || ["pipe", "pipe", "pipe"],
          windowsHide: options.windowsHide !== false,
        });
      } catch (err) {
        await cancelSlot(slot.id);
        throw err;
      }

      const childPid = child && typeof child.pid === "number" ? child.pid : 0;
      let bound = false;
      try {
        if (childPid > 0) {
          bound = Boolean(await pipeCtl.bindVerifiedChild(slot.id, childPid));
        }
      } catch {
        bound = false;
      }

      if (!bound) {
        await cancelSlot(slot.id);
        try {
          child.kill("SIGKILL");
        } catch {}
        throw new Error("密封子 Agent 密钥管道内核身份绑定失败");
      }

      return child;
    };

    Object.defineProperty(globalThis, SUBAGENT_LAUNCHER_SYMBOL, {
      value: Object.freeze({
        bootUrl,
        spawn: trustedSpawn,
      }),
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
};
