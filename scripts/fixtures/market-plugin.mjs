// 仅用于测试，不上架；依赖为零，只注册一条可通过 RPC 发现的命令。
export const pluginName = "core-probe";
export const pluginCommand = "primus-market-probe";
export const pluginFiles = {
  "market.yaml": "title: 插件探针\nversion: 1.0.0\ncategory: dev\n",
  "extensions/probe.js": `export default function activate(api) {
    api.registerCommand("${pluginCommand}", {
      description: "Market plugin loading probe",
      handler: async () => {},
    });
  }\n`,
};
