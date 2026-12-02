"use client";

import { type ComponentType, type ReactNode, useCallback, useEffect, useState } from "react";
import { strings } from "@/lib/strings";

type LazyProps = {
  /** 加载中的占位 */
  fallback?: ReactNode;
  /** 加载失败时的界面（默认是一行提示 + “重试”）；调用 retry 重新下载组件代码 */
  renderError?: (retry: () => void) => ReactNode;
};

/**
 * 首屏不需要的重组件按需加载（代码分割）：组件代码在第一次用到、或 `preload()`（启动后空闲时预取）时才下载。
 * 与 React.lazy 的区别：模块已加载过时同步渲染，不经过 Suspense 闪一下占位——预取过的面板打开时没有空白帧，
 * 测试里先 `await preload()` 也能同步查询。加载失败时显示错误提示与“重试”（重新下载；下次挂载同样会重试），
 * 成功加载后全局复用，不再请求。
 */
export function preloadable<P extends object>(
  load: () => Promise<ComponentType<P>>,
): {
  Component: ComponentType<P & LazyProps>;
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

  type State = { C: ComponentType<P> } | { failed: true } | undefined;

  // biome-ignore lint/correctness/noComponentHookFactories: preloadable 只在模块顶层调用一次，组件身份稳定
  function Lazy({ fallback = null, renderError, ...props }: P & LazyProps) {
    // 函数组件存进 state 要包一层，否则会被当成更新函数调用
    const [state, setState] = useState<State>(() => (loaded ? { C: loaded } : undefined));
    useEffect(() => {
      if (state) return;
      let live = true;
      ensure().then(
        (C) => {
          if (live) setState({ C });
        },
        (e: unknown) => {
          console.error("按需加载组件失败", e);
          if (live) setState({ failed: true });
        },
      );
      return () => {
        live = false;
      };
    }, [state]);
    // 回到“加载中”，effect 重新调用 ensure()（失败时 pending 已清空，会重新下载）
    const retry = useCallback(() => setState(loaded ? { C: loaded } : undefined), []);
    if (!state) return <>{fallback}</>;
    if ("failed" in state) {
      return <>{renderError ? renderError(retry) : <LoadError onRetry={retry} />}</>;
    }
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

/** 按需加载失败的默认界面：一行提示 + 重试 */
export function LoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert" className="flex items-center gap-2 px-3 py-2 text-xs text-muted">
      <span className="min-w-0">{strings.errors.loadFailed}</span>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-md px-2 font-medium text-fg outline-none ring-1 ring-border ring-inset transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent/40"
      >
        {strings.errors.retry}
      </button>
    </div>
  );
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
