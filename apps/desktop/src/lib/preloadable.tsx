"use client";

import { type ComponentType, type ReactNode, useEffect, useState } from "react";

/**
 * 首屏不需要的重组件按需加载（代码分割）：组件代码在第一次用到、或 `preload()`（启动后空闲时预取）时才下载。
 * 与 React.lazy 的区别：模块已加载过时同步渲染，不经过 Suspense 闪一下占位——预取过的面板打开时没有空白帧，
 * 测试里先 `await preload()` 也能同步查询。加载失败时显示占位并在下次挂载时重试。
 */
export function preloadable<P extends object>(
  load: () => Promise<ComponentType<P>>,
): {
  Component: ComponentType<P & { fallback?: ReactNode }>;
  preload: () => Promise<void>;
} {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  const ensure = (): Promise<ComponentType<P>> => {
    pending ??= load().then(
      (c) => {
        loaded = c;
        return c;
      },
      (e: unknown) => {
        pending = undefined;
        throw e;
      },
    );
    return pending;
  };

  // biome-ignore lint/correctness/noComponentHookFactories: preloadable 只在模块顶层调用一次，组件身份稳定
  function Lazy({ fallback = null, ...props }: P & { fallback?: ReactNode }) {
    // 函数组件存进 state 要包一层，否则会被当成更新函数调用
    const [state, setState] = useState<{ C: ComponentType<P> } | undefined>(() =>
      loaded ? { C: loaded } : undefined,
    );
    useEffect(() => {
      if (state) return;
      let live = true;
      ensure().then(
        (C) => {
          if (live) setState({ C });
        },
        (e: unknown) => console.error("按需加载组件失败", e),
      );
      return () => {
        live = false;
      };
    }, [state]);
    if (!state) return <>{fallback}</>;
    const C = state.C;
    return <C {...(props as P)} />;
  }

  return {
    Component: Lazy,
    preload: () =>
      ensure().then(
        () => {},
        () => {},
      ),
  };
}

/** 启动后浏览器空闲时执行（预取按需加载的组件）；没有 requestIdleCallback 的环境退回定时器 */
export function whenIdle(task: () => void, timeoutMs = 2000): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(task, { timeout: timeoutMs });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(task, Math.min(timeoutMs, 1000));
  return () => window.clearTimeout(id);
}
