import type { KnowledgeAuthStatus, KnowledgeLoginInput } from "../types";

// 浏览器预览与测试用的 Primind（WeKnora）模拟数据。

const MOCK_DEFAULT_BASE_URL = "http://172.16.16.154:45002";

const MOCK_KBS = [
  {
    id: "kb-arch",
    name: "系统架构与接口规范",
    description: "核心服务拓扑、鉴权约定与跨端协议说明",
    knowledge_count: 2,
  },
  {
    id: "kb-handbook",
    name: "研发工程手册",
    description: "发布流程、代码审查与版本发布检查清单",
    knowledge_count: 1,
  },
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
    email: "demo@primind.local",
    username: "演示账号",
    tenantName: "默认工作区",
  };

  return {
    async authStatus(): Promise<KnowledgeAuthStatus> {
      return structuredClone(state);
    },

    async authLogin(input: KnowledgeLoginInput): Promise<KnowledgeAuthStatus> {
      const email = input.email.trim();
      if (!email) throw new Error("请输入账号邮箱");
      if (!input.password) throw new Error("请输入密码");
      const baseUrl = input.baseUrl?.trim().replace(/\/+$/, "") || state.baseUrl;
      state = {
        loggedIn: true,
        baseUrl,
        defaultBaseUrl: MOCK_DEFAULT_BASE_URL,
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
      return mockKnowledgeRequest(method, path, body);
    },
  };
}

export async function mockKnowledgeRequest(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  _body?: Record<string, unknown>,
): Promise<unknown> {
  if (!path.startsWith("/api/v1")) {
    throw new Error("知识库请求路径必须以 /api/v1/ 开头");
  }
  const [route = "", rawQuery = ""] = path.split("?");
  const params = new URLSearchParams(rawQuery);

  if (method === "GET" && route === "/api/v1/knowledge-bases") {
    return { success: true, data: structuredClone(MOCK_KBS) };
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

  const chunksMatch = /^\/api\/v1\/chunks\/([^/]+)\/([^/]+)$/.exec(route);
  if (method === "GET" && chunksMatch?.[2]) {
    const docId = decodeURIComponent(chunksMatch[2]);
    return { success: true, data: structuredClone(MOCK_CHUNKS[docId] ?? []) };
  }

  return { success: true, data: [] };
}
