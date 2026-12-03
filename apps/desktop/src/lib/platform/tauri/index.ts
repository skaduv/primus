import type { CoreBatch } from "@primus/protocol";
import { Channel, invoke } from "@tauri-apps/api/core";
import {
  type ChannelStatus,
  COMMANDS,
  type ModelsInfo,
  type Platform,
  type SessionIndexEvent,
  type SpeechEvent,
  toPlatformError,
  type UpdateStatus,
} from "../types";

/** 去掉值为 undefined 的键：薄壳严格校验字段，缺省的可选字段不传 */
function defined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

// 真实实现：逐个映射到薄壳命令（附录 B）。参数名用 camelCase，Tauri 会转换为 Rust 端的 snake_case。
// 会话事件与终端输出经 Channel 推送（第 7.1 节）。
export function createTauriPlatform(): Platform {
  // 结构化错误（{ code, message }）转成 PlatformError，界面据 code 区分处理
  const call = <T>(name: keyof Platform, args?: Record<string, unknown>) =>
    invoke<T>(COMMANDS[name], args).catch((e: unknown) => {
      throw toPlatformError(e);
    });

  return {
    appInfo: async () => ({ ...(await call("appInfo")), runtime: "tauri" }),

    workspaceOpen: (path) => call("workspaceOpen", { path }),
    workspaceList: () => call("workspaceList"),
    workspaceRemove: (path) => call("workspaceRemove", { path }),
    workspaceInspect: (path) => call("workspaceInspect", { path }),
    workspaceTrust: (path, trusted) => call("workspaceTrust", { path, trusted }),
    dialogPickFolder: () => call("dialogPickFolder"),
    dialogPickFiles: () => call("dialogPickFiles"),
    imageSave: (path) => call("imageSave", { path }),
    subagentTranscript: (path) => call("subagentTranscript", { path }),
    subagentSettingsGet: () => call("subagentSettingsGet"),
    subagentSettingsSet: (settings) => call("subagentSettingsSet", { settings }),
    webSettingsGet: () => call("webSettingsGet"),
    webSettingsSet: (enabled) => call("webSettingsSet", { enabled }),
    memorySettingsGet: () => call("memorySettingsGet"),
    memorySettingsSet: (enabled) => call("memorySettingsSet", { enabled }),
    notificationSettingsGet: () => call("notificationSettingsGet"),
    notificationSettingsSet: (settings) =>
      call("notificationSettingsSet", {
        settings: {
          turnComplete: settings.turnComplete,
          needsInput: settings.needsInput,
          sound: settings.sound,
        },
      }),
    notificationShow: (request) =>
      call("notificationShow", {
        request: {
          title: request.title,
          body: request.body,
          tag: request.tag,
          attention: request.attention,
        },
      }),
    notificationWatch: (onActivate) => {
      const channel = new Channel<string>();
      channel.onmessage = onActivate;
      return call("notificationWatch", { onEvent: channel });
    },

    scheduleList: () => call("scheduleList"),
    scheduleSave: (input) =>
      call("scheduleSave", {
        input: {
          ...(input.id ? { id: input.id } : {}),
          name: input.name,
          prompt: input.prompt,
          workspace: input.workspace,
          schedule: input.schedule,
          permissionMode: input.permissionMode,
          model: input.model,
          enabled: input.enabled,
        },
      }),
    scheduleDelete: (id) => call("scheduleDelete", { id }),
    scheduleSetEnabled: (id, enabled) => call("scheduleSetEnabled", { id, enabled }),
    scheduleRunNow: (id) => call("scheduleRunNow", { id }),
    scheduleStop: (id) => call("scheduleStop", { id }),
    scheduleRuns: (id) => call("scheduleRuns", { id: id ?? null }),
    scheduleWatch: (onChange) => {
      const channel = new Channel<null>();
      channel.onmessage = () => onChange();
      return call("scheduleWatch", { onEvent: channel });
    },

    sessionDefaultWorkspace: () => call("sessionDefaultWorkspace"),
    sessionList: (workspace, cursor) => call("sessionList", { workspace, cursor }),
    sessionListArchived: (workspace) => call("sessionListArchived", { workspace }),
    sessionSearch: (workspace, query) => call("sessionSearch", { workspace, query }),
    sessionWatch: (onChange) => {
      const channel = new Channel<SessionIndexEvent>();
      channel.onmessage = onChange;
      return call("sessionWatch", { onEvent: channel });
    },
    sessionOpen: (workspace, sessionPath, onBatch) => {
      const channel = new Channel<CoreBatch>();
      channel.onmessage = onBatch;
      return call("sessionOpen", { workspace, sessionPath, onEvent: channel });
    },
    sessionClose: (sessionKey) => call("sessionClose", { sessionKey }),
    sessionDelete: (sessionPath) => call("sessionDelete", { sessionPath }),
    sessionArchive: (sessionPath, archived) => call("sessionArchive", { sessionPath, archived }),

    coreSend: (sessionKey, record) => call("coreSend", { sessionKey, record }),
    coreRestart: (sessionKey) => call("coreRestart", { sessionKey }),

    settingsGet: () => call("settingsGet"),
    settingsSet: (patch) => call("settingsSet", { patch }),
    sshConnect: (request) => call("sshConnect", { request }),
    sshCredentialStatus: (serverIds) => call("sshCredentialStatus", { serverIds }),
    sshClearSecret: (serverId) => call("sshClearSecret", { serverId }),
    usageStats: (query) => call("usageStats", { query }),
    usageHeatmap: (query) => call("usageHeatmap", { query }),
    knowledgeRequest: (method, path, body) =>
      call("knowledgeRequest", { method, path, body: body ?? null }),
    knowledgeAuthStatus: () => call("knowledgeAuthStatus"),
    knowledgeAuthLogin: (input) =>
      call("knowledgeAuthLogin", {
        input: defined({
          email: input.email,
          password: input.password,
          baseUrl: input.baseUrl,
        }),
      }),
    knowledgeAuthLogout: () => call("knowledgeAuthLogout"),

    authStatus: () => call("authStatus"),
    authLogin: () => call("authLogin"),
    authLogout: () => call("authLogout"),
    modelsGet: () => call("modelsGet"),
    modelsRefresh: () => call("modelsRefresh"),
    modelsSetDefault: (model) => call("modelsSetDefault", { model }),
    modelsWatch: (onChange) => {
      const channel = new Channel<ModelsInfo>();
      channel.onmessage = onChange;
      return call("modelsWatch", { onEvent: channel });
    },
    providersList: () => call("providersList"),
    // 薄壳严格校验字段：只传契约里的字段，缺省的可选字段不传
    providerSave: (input) =>
      call("providerSave", {
        input: defined({
          id: input.id,
          name: input.name,
          api: input.api,
          baseUrl: input.baseUrl,
          apiKey: input.apiKey,
          enabled: input.enabled,
          models: input.models.map((m) => ({
            id: m.id,
            name: m.name,
            reasoning: m.reasoning,
            input: m.input,
            contextWindow: m.contextWindow,
            maxTokens: m.maxTokens,
          })),
        }),
      }),
    providerDelete: (id) => call("providerDelete", { id }),
    providerFetchModels: (input) =>
      call("providerFetchModels", {
        input: defined({
          id: input.id,
          api: input.api,
          baseUrl: input.baseUrl,
          apiKey: input.apiKey,
        }),
      }),

    shellDetect: () => call("shellDetect"),
    fsTree: (workspace, path) => call("fsTree", { workspace, path }),
    fsRead: (workspace, path) => call("fsRead", { workspace, path }),
    gitStatus: (workspace) => call("gitStatus", { workspace }),
    gitDiff: (workspace, path) => call("gitDiff", { workspace, path }),
    gitBranch: (workspace) => call("gitBranch", { workspace }),
    attachmentImage: (path, maxEdge) => call("attachmentImage", { path, maxEdge }),
    speechAvailable: () => call("speechAvailable"),
    speechStart: (onEvent) => {
      const channel = new Channel<SpeechEvent>();
      channel.onmessage = onEvent;
      return call("speechStart", { onEvent: channel });
    },
    // 原始字节作为请求体（不经 JSON），薄壳按 InvokeBody::Raw 读取；会话编号放在请求头
    speechAudio: (session, pcm) =>
      invoke<void>(COMMANDS.speechAudio, pcm, {
        headers: { "x-speech-session": String(session) },
      }).catch((e: unknown) => {
        throw toPlatformError(e);
      }),
    speechStop: (session) => call("speechStop", { session }),

    terminalOpen: (cwd, onData) => {
      const channel = new Channel<string>();
      channel.onmessage = onData;
      return call("terminalOpen", { cwd, onData: channel });
    },
    terminalWrite: (terminalId, data) => call("terminalWrite", { terminalId, data }),
    terminalResize: (terminalId, cols, rows) => call("terminalResize", { terminalId, cols, rows }),
    terminalClose: (terminalId) => call("terminalClose", { terminalId }),

    openExternal: (target) => call("openExternal", { target }),
    openPath: (path) => call("openPath", { path }),
    revealPath: (path) => call("revealPath", { path }),
    previewFile: (path) => call("previewFile", { path }),
    // 薄壳以原始字节返回（tauri::ipc::Response），invoke 得到 ArrayBuffer
    previewFileBytes: (path) => call("previewFileBytes", { path }),
    previewDir: (path) => call("previewDir", { path }),
    previewServe: (path) => call("previewServe", { path }),
    skillsList: () => call("skillsList"),
    skillStage: (source) => call("skillStage", { source }),
    skillInstall: (stageId, name, overwrite) => call("skillInstall", { stageId, name, overwrite }),
    skillDiscard: (stageId) => call("skillDiscard", { stageId }),
    skillDelete: (file) => call("skillDelete", { file }),
    skillSetEnabled: (file, enabled) => call("skillSetEnabled", { file, enabled }),
    mcpConfigRead: () => call("mcpConfigRead"),
    mcpConfigWrite: (text, version) => call("mcpConfigWrite", { text, version }),
    mcpList: () => call("mcpList"),
    mcpLogin: (name) => call("mcpLogin", { name }),
    mcpLogout: (name) => call("mcpLogout", { name }),
    marketIndexFetch: (force) => call("marketIndexFetch", { force }),
    marketAsset: (path) => call("marketAsset", { path }),
    marketInstall: (kind, name, version) => call("marketInstall", { kind, name, version }),
    marketUninstall: (kind, name) => call("marketUninstall", { kind, name }),
    marketInstalledList: () => call("marketInstalledList"),
    marketPluginSetEnabled: (name, enabled) => call("marketPluginSetEnabled", { name, enabled }),
    channelStatus: (name) => call("channelStatus", { name }),
    channelConnect: (name) => call("channelConnect", { name }),
    channelAuthInput: (name, code) => call("channelAuthInput", { name, code }),
    channelDisconnect: (name) => call("channelDisconnect", { name }),
    channelWatch: async (onChange) => {
      const channel = new Channel<ChannelStatus>();
      channel.onmessage = onChange;
      const id = await call<number>("channelWatch", { onEvent: channel });
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        channel.onmessage = () => {};
        // 退订不是 Platform 方法（只随 channelWatch 返回），直接调用薄壳命令；失败时薄壳端订阅会随窗口销毁
        void invoke("channel_unwatch", { id }).catch(() => {});
      };
    },
    marketEnvGet: (name) => call("marketEnvGet", { name }),
    marketEnvSet: (name, values) => call("marketEnvSet", { name, values }),
    marketEnvCheck: (name, values) => call("marketEnvCheck", { name, values }),
    marketConfigMark: (name, installId, pending) =>
      call("marketConfigMark", { name, installId, pending }),
    storageUsage: () => call("storageUsage"),
    storageClean: (category) => call("storageClean", { category }),
    diagnosticsExport: (options) => call("diagnosticsExport", { options }),
    updateStatus: () => call("updateStatus"),
    updateWatch: (onChange) => {
      const channel = new Channel<UpdateStatus>();
      channel.onmessage = onChange;
      return call("updateWatch", { onEvent: channel });
    },
    updateCheck: (channel) => call("updateCheck", { channel: channel ?? null }),
    updateSettingsSet: (patch) =>
      call("updateSettingsSet", {
        autoUpdate: patch.autoUpdate ?? null,
        channel: patch.channel ?? null,
      }),
    updateInstall: (force) => call("updateInstall", { force: force ?? false }),
    logWrite: (level, message) => call("logWrite", { level, message }),
  };
}
