// primus-subagent 给模型看的文案（集中管理）。

import { SUBAGENT_MAX_CONCURRENCY } from "@primus/protocol";

export const TASK_MAX_CHARS = 8000;
export const NAME_MAX_CHARS = 24;

export const TEXT = {
  label: "子 Agent",
  description: `把一项独立的调研或检索任务交给子 Agent，在独立上下文里完成并只返回结论。适合需要大范围阅读代码或资料且结论简短的任务；只读少量已知文件或连续改代码时直接完成。独立任务可在同一轮并行调用（最多并发 ${SUBAGENT_MAX_CONCURRENCY} 个）。子 Agent 看不到当前对话，task 必须自包含；不能向用户提问；修改前自行核对关键结论。默认工具为只读（read/grep/find/ls，联网开启时含 web_search/web_fetch）；需要修改文件或跑命令时在 tools 加上 edit/write/bash 或 powershell（计划模式下不可申请；多个子 Agent 不要改同一批文件）。`,
  snippet: "把独立的调研任务交给子 Agent，在独立上下文里完成并只返回结论",
  params: {
    task: "交给子 Agent 的完整任务说明（目标、范围、线索、返回格式）",
    name: `几个字的任务名称，显示在界面上（${NAME_MAX_CHARS} 字以内）`,
    tools:
      "子 Agent 可用的工具，默认 read、grep、find、ls（联网开启时另有 web_search、web_fetch）；要修改文件或运行命令时加上 edit、write、bash / powershell（只读工具总会给全）",
    model:
      "子 Agent 使用的模型 `<渠道 ID>/<模型 ID>`，通常不传（使用设置里的子 Agent 模型，未设置时与当前会话相同）",
  },
  error: {
    task: "缺少任务说明（task）",
    taskTooLong: `任务说明超过 ${TASK_MAX_CHARS} 个字符`,
    tools: (bad: string, allowed: string) => `不支持的工具：${bad}。可用：${allowed}`,
    notActive: (tools: string) => `当前会话没有启用这些工具，子 Agent 不能使用：${tools}`,
    planWrite: "计划模式只读：子 Agent 不能使用修改文件或运行命令的工具",
    webOff: "联网已关闭，子 Agent 不能使用 web_search / web_fetch",
    model: (m: string, list: string) =>
      `没有可用的模型 ${m}（格式为 <渠道 ID>/<模型 ID>）。可用的模型：${list}`,
    unavailable: "当前环境不能启动子 Agent",
    exited: (code: string) => `子 Agent 进程意外退出（${code}）`,
    noAnswer: "子 Agent 没有给出结论",
  },
  status: {
    cancelled: "[cancelled] 用户已停止子 Agent",
    planStopped:
      "[cancelled] 已进入计划模式（只读），会修改文件或运行命令的子 Agent 已停止。以下是它已有的结论：",
    failed: (e: string) => `[failed] 子 Agent 失败：${e}`,
    timeout: (min: number) => `[timeout] 子 Agent 超过 ${min} 分钟，已中止。以下是它已有的结论：`,
    limit: (n: number) => `[limit] 子 Agent 调用工具超过 ${n} 轮，已中止。以下是它已有的结论：`,
    truncated: "[结论过长，已截断；完整过程已保存，用户可以在子 Agent 卡片里查看]",
  },
} as const;

/** 追加到子 Agent 系统提示词末尾的工作方式说明 */
export const CHILD_PROMPT = `
# 子 Agent
你是主 Agent 委派的子 Agent，在独立的上下文里完成一项任务，用户看不到你的中间过程。
- 只做任务说明里要求的事，不要扩大范围；不要向用户提问，信息不足时按最合理的理解完成，并在结论里写明假设。
- 高效使用工具：先用 grep / find 缩小范围，再读相关片段；不要通读无关文件。
- 有修改文件或运行命令的工具时，只改任务要求的文件；改之前先读，改完在结论里列出改了哪些文件、各改了什么。用户拒绝某次操作时不要换个方式绕过，在结论里说明。
- 中间不需要说明进度。完成后用最后一条回复给出完整结论：直接回答任务，列出关键文件路径与行号、依据，以及没有解决或不确定的地方。结论要能独立看懂，不要写“见上文”。`;
