// 发布与冒烟测试专用；不从官方市场读取条目，也不调用真实服务。
function stdioServer(toolNames: string[]): string {
  return `
import { createInterface } from "node:readline";
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  if (request.method === "initialize") {
    result = {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "market-test", version: "1.0.0" },
    };
  } else if (request.method === "tools/list") {
    result = {
      tools: ${JSON.stringify(toolNames)}.map((name) => ({
        name,
        inputSchema: { type: "object", properties: {} },
      })),
    };
  } else {
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`;
}

export const clockServer = stdioServer(["current_time", "format_time", "date_diff"]);

const base = "version: 1.0.0\ncategory: life\nruntime: node\nentry: index.mjs\n";
export const marketMcpFixtures = {
  "mcp/datetime/market.yaml": `title: 测试时钟\n${base}`,
  "mcp/datetime/server/index.mjs": clockServer,
  "mcp/amap-weather/market.yaml": `title: 测试天气\n${base}env:\n  AMAP_KEY:\n    label: 测试密钥\n    required: true\n    secret: true\n`,
  "mcp/amap-weather/server/index.mjs": stdioServer(["weather_now", "weather_forecast"]),
};
