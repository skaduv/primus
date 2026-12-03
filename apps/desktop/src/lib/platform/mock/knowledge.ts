import type { KnowledgeAuthStatus, KnowledgeLoginInput } from "../types";

// 浏览器预览与测试用的 Primind（WeKnora）模拟数据。路径、地址校验与薄壳 knowledge.rs 的契约保持一致。

// TODO(安全)：与薄壳 DEFAULT_BASE_URL 同步，正式发布前切换为 HTTPS 域名
const MOCK_DEFAULT_BASE_URL = "http://172.16.16.154:45002";

function isLocalNetworkHost(rawHost: string): boolean {
  const host = rawHost.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  if (host.includes(":")) {
    const first = Number.parseInt(host.split(":")[0] || "0", 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return false;
}

/** 与薄壳 validate_base_url 一致：https 任意；http 只允许本机 / 私网 / 链路本地；不允许账号、查询与片段 */
export function validateMockBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("知识库服务地址不能为空");
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error("知识库服务地址无效");
  }
  if (
    (u.protocol !== "http:" && u.protocol !== "https:") ||
    !u.hostname ||
    u.username ||
    u.password ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    throw new Error("知识库服务地址仅支持标准 http / https 根地址");
  }
  if (u.protocol === "http:" && !isLocalNetworkHost(u.hostname)) {
    throw new Error("公网知识库服务地址必须使用 https（仅本机与内网地址允许 http）");
  }
  return trimmed;
}

/** 与薄壳 validate_api_path 一致：只允许 `/api/v1/` 命名空间，禁止路径穿越与编码绕过 */
export function validateMockApiPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed.startsWith("/api/v1/")) {
    throw new Error("知识库请求路径必须以 /api/v1/ 开头");
  }
  if (/[\\#\s]/.test(trimmed) || Array.from(trimmed).some((c) => c.charCodeAt(0) < 0x20)) {
    throw new Error("知识库请求路径包含非法字符");
  }
  const [route = ""] = trimmed.split("?");
  const lower = route.toLowerCase();
  if (
    ["%2e", "%2f", "%5c", "%00"].some((bad) => lower.includes(bad)) ||
    route.split("/").some((seg) => seg === "." || seg === "..")
  ) {
    throw new Error("知识库请求路径不允许包含相对路径段");
  }
  return trimmed;
}

const isInsecure = (url: string) => url.startsWith("http:");

interface MockKb {
  id: string;
  name: string;
  description: string;
  type: "document" | "faq";
  knowledge_count: number;
  chunk_count: number;
  is_pinned: boolean;
  embedding_model_id: string;
  summary_model_id: string;
  vlm_config: { enabled: boolean };
  extract_config?: { enabled: boolean };
}

const INITIAL_MOCK_KBS: readonly MockKb[] = [
  {
    id: "kb-arch",
    name: "RAG",
    description: "",
    type: "document",
    knowledge_count: 8,
    chunk_count: 12,
    is_pinned: true,
    embedding_model_id: "emb-default",
    summary_model_id: "llm-default",
    vlm_config: { enabled: true },
  },
  {
    id: "kb-handbook",
    name: "研发工程手册",
    description: "发布流程、代码审查与版本发布检查清单",
    type: "document",
    knowledge_count: 1,
    chunk_count: 3,
    is_pinned: false,
    embedding_model_id: "emb-default",
    summary_model_id: "llm-default",
    vlm_config: { enabled: false },
  },
];

const MOCK_MODELS = [
  { id: "emb-default", name: "bge-m3", type: "Embedding" },
  { id: "llm-default", name: "deepseek-chat", type: "KnowledgeQA" },
];

const MOCK_DOCS: Record<
  string,
  readonly {
    id: string;
    title: string;
    file_size: number;
    parse_status: string;
    updated_at: string;
  }[]
> = {
  "kb-arch": [
    {
      id: "doc-overview",
      title: "Primus 总体架构说明.md",
      file_size: 18_432,
      parse_status: "completed",
      updated_at: "2026-12-01T10:00:00Z",
    },
    {
      id: "doc-api",
      title: "知识库服务接口契约.pdf",
      file_size: 245_760,
      parse_status: "completed",
      updated_at: "2026-12-02T14:30:00Z",
    },
  ],
  "kb-handbook": [
    {
      id: "doc-release",
      title: "版本发布与验收规范.md",
      file_size: 9_216,
      parse_status: "completed",
      updated_at: "2026-11-28T09:15:00Z",
    },
  ],
};

const MOCK_CHUNKS: Record<string, readonly { id: string; chunk_index: number; content: string }[]> =
  {
    "doc-overview": [
      {
        id: "chk-1",
        chunk_index: 0,
        content: "乾元采用 Tauri 薄壳、Next.js 静态前端与内置 Node 运行的 Agent Core 三层架构。",
      },
      {
        id: "chk-2",
        chunk_index: 1,
        content: "第一方扩展统一打包为 primus-bundle.js，通过公开扩展接口注册只读与工程工具。",
      },
    ],
    "doc-api": [
      {
        id: "chk-3",
        chunk_index: 0,
        content: "混合检索接口结合向量语义相似度与关键词匹配，按相关性得分融合排序返回文本分块。",
      },
    ],
    "doc-release": [
      {
        id: "chk-4",
        chunk_index: 0,
        content: "所有改动先合并至 dev 分支，通过 lint、单测与安装包冒烟后再发起合并至 main。",
      },
    ],
  };

export function createMockKnowledgeClient() {
  let state: KnowledgeAuthStatus = {
    loggedIn: true,
    baseUrl: MOCK_DEFAULT_BASE_URL,
    defaultBaseUrl: MOCK_DEFAULT_BASE_URL,
    insecure: isInsecure(MOCK_DEFAULT_BASE_URL),
    needsRelogin: false,
    email: "demo@primind.local",
    username: "演示账号",
    tenantName: "默认工作区",
  };
  let kbs: MockKb[] = structuredClone([...INITIAL_MOCK_KBS]);
  let nextSeq = 1;

  return {
    async authStatus(): Promise<KnowledgeAuthStatus> {
      return structuredClone(state);
    },

    async authLogin(input: KnowledgeLoginInput): Promise<KnowledgeAuthStatus> {
      const email = input.email.trim();
      if (!email) throw new Error("请输入账号邮箱");
      if (!input.password) throw new Error("请输入密码");
      // 显式传入即生效（传默认地址即恢复默认），不传沿用当前地址；校验规则与薄壳一致
      const baseUrl = input.baseUrl?.trim() ? validateMockBaseUrl(input.baseUrl) : state.baseUrl;
      state = {
        loggedIn: true,
        baseUrl,
        defaultBaseUrl: MOCK_DEFAULT_BASE_URL,
        insecure: isInsecure(baseUrl),
        needsRelogin: false,
        email,
        username: email.split("@")[0] || email,
        tenantName: "默认工作区",
      };
      return structuredClone(state);
    },

    async authLogout(): Promise<KnowledgeAuthStatus> {
      state = {
        loggedIn: false,
        baseUrl: state.baseUrl,
        defaultBaseUrl: MOCK_DEFAULT_BASE_URL,
        insecure: isInsecure(state.baseUrl),
        needsRelogin: false,
      };
      return structuredClone(state);
    },

    async request(
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      body?: Record<string, unknown>,
    ): Promise<unknown> {
      if (!state.loggedIn) {
        throw new Error("尚未登录知识库账号，请点击右上角设置进行配置");
      }
      validateMockApiPath(path);
      const [route = ""] = path.trim().split("?");

      if (method === "GET" && route === "/api/v1/knowledge-bases") {
        return { success: true, data: structuredClone(kbs) };
      }

      if (method === "POST" && route === "/api/v1/knowledge-bases") {
        const name = typeof body?.name === "string" ? body.name.trim() : "";
        if (!name) throw new Error("知识库名称不能为空");
        const created: MockKb = {
          id: `kb-new-${nextSeq++}`,
          name,
          description: typeof body?.description === "string" ? body.description.trim() : "",
          type: "document",
          knowledge_count: 0,
          chunk_count: 0,
          is_pinned: false,
          embedding_model_id:
            typeof body?.embedding_model_id === "string" ? body.embedding_model_id : "emb-default",
          summary_model_id:
            typeof body?.summary_model_id === "string" ? body.summary_model_id : "llm-default",
          vlm_config: { enabled: false },
        };
        kbs = [created, ...kbs];
        return { success: true, data: structuredClone(created) };
      }

      const pinMatch = /^\/api\/v1\/knowledge-bases\/([^/]+)\/pin$/.exec(route);
      if (method === "PUT" && pinMatch?.[1]) {
        const kbId = decodeURIComponent(pinMatch[1]);
        let nextPinned = false;
        kbs = kbs.map((kb) => {
          if (kb.id !== kbId) return kb;
          nextPinned = !kb.is_pinned;
          return { ...kb, is_pinned: nextPinned };
        });
        return {
          success: true,
          data: {
            is_pinned: nextPinned,
            pinned_at: nextPinned ? new Date().toISOString() : null,
          },
        };
      }

      const delMatch = /^\/api\/v1\/knowledge-bases\/([^/]+)$/.exec(route);
      if (method === "DELETE" && delMatch?.[1]) {
        const kbId = decodeURIComponent(delMatch[1]);
        kbs = kbs.filter((kb) => kb.id !== kbId);
        return { success: true };
      }

      if (method === "GET" && route === "/api/v1/models") {
        return { success: true, data: structuredClone(MOCK_MODELS) };
      }

      return mockKnowledgeRequest(method, path, body);
    },
  };
}

export async function mockKnowledgeRequest(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  _body?: Record<string, unknown>,
): Promise<unknown> {
  validateMockApiPath(path);
  const [route = "", rawQuery = ""] = path.trim().split("?");
  const params = new URLSearchParams(rawQuery);

  if (method === "GET" && route === "/api/v1/knowledge-bases") {
    return { success: true, data: structuredClone([...INITIAL_MOCK_KBS]) };
  }

  if (method === "GET" && route === "/api/v1/models") {
    return { success: true, data: structuredClone(MOCK_MODELS) };
  }

  const docsMatch = /^\/api\/v1\/knowledge-bases\/([^/]+)\/knowledge$/.exec(route);
  if (method === "GET" && docsMatch?.[1]) {
    const kbId = decodeURIComponent(docsMatch[1]);
    const keyword = (params.get("keyword") ?? "").trim().toLowerCase();
    const list = (MOCK_DOCS[kbId] ?? []).filter(
      (d) => !keyword || d.title.toLowerCase().includes(keyword),
    );
    return { success: true, data: structuredClone(list) };
  }

  const chunksMatch = /^\/api\/v1\/chunks\/([^/]+)$/.exec(route);
  if (method === "GET" && chunksMatch?.[1]) {
    const docId = decodeURIComponent(chunksMatch[1]);
    return { success: true, data: structuredClone(MOCK_CHUNKS[docId] ?? []) };
  }

  return { success: true, data: [] };
}
