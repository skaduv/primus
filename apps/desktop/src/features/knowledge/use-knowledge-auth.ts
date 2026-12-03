"use client";

// 知识库账号：进入页面先检查登录状态，再交给调用方决定是否拉取列表；登录 / 退出各自带忙碌标记。
import { useCallback, useEffect, useRef, useState } from "react";
import { getPlatform, type KnowledgeAuthStatus, type KnowledgeLoginInput } from "@/lib/platform";

export interface UseKnowledgeAuthOptions {
  /**
   * 首次状态检查结束时调用一次。`status` 为 null 表示平台没有账号接口或检查失败（按可直接请求处理）。
   */
  onResolved: (status: KnowledgeAuthStatus | null) => void;
}

export function useKnowledgeAuth({ onResolved }: UseKnowledgeAuthOptions) {
  const [authStatus, setAuthStatus] = useState<KnowledgeAuthStatus | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [submittingLogin, setSubmittingLogin] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const onResolvedRef = useRef(onResolved);
  onResolvedRef.current = onResolved;

  useEffect(() => {
    let cancelled = false;
    setCheckingAuth(true);
    getPlatform()
      .then(async (p) => {
        if (!p.knowledgeAuthStatus) {
          if (cancelled) return;
          setCheckingAuth(false);
          onResolvedRef.current(null);
          return;
        }
        const status = await p.knowledgeAuthStatus();
        if (cancelled) return;
        setAuthStatus(status);
        setCheckingAuth(false);
        onResolvedRef.current(status);
      })
      .catch(() => {
        if (cancelled) return;
        setCheckingAuth(false);
        onResolvedRef.current(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** 登录（含切换账号）；失败时抛出，由表单展示错误 */
  const login = useCallback(async (input: KnowledgeLoginInput): Promise<KnowledgeAuthStatus> => {
    setSubmittingLogin(true);
    try {
      const p = await getPlatform();
      const status = await p.knowledgeAuthLogin(input);
      setAuthStatus(status);
      return status;
    } finally {
      setSubmittingLogin(false);
    }
  }, []);

  /** 退出登录；失败时抛出 */
  const logout = useCallback(async (): Promise<KnowledgeAuthStatus> => {
    setLoggingOut(true);
    try {
      const p = await getPlatform();
      const status = await p.knowledgeAuthLogout();
      setAuthStatus(status);
      return status;
    } finally {
      setLoggingOut(false);
    }
  }, []);

  return {
    authStatus,
    checkingAuth,
    submittingLogin,
    loggingOut,
    busyAuth: submittingLogin || loggingOut,
    login,
    logout,
  };
}
