# mcp/：能力市场的 MCP 服务器

这里将放乾元官方能力市场的 **MCP 服务器**条目（ADR 0024 第 4.1、6、7 节）。**M2 之前不接受条目**：
`scripts/build-market.mjs` 发现这里有子目录时直接失败，因为按架构预打包依赖、连接冒烟与环境变量表单还没有实现。

计划中的结构（M2 落地时以本文件更新后的规范为准）：

```
mcp/
└─ <名>/
   ├─ market.yaml     元数据 + 服务器模板：transport（stdio / http）、runtime（node / python）、entry、
   │                  需要用户填写的 env / headers（只声明名字、标签与获取指引，不带值）、exposure
   └─ server/         stdio 服务器源码或锁定的依赖清单；远程（http）服务器没有此目录
```

- 内置 `node.exe` 没有 npm、`npx`，也没有 `uvx`：依赖必须在 CI 上用与发布版相同的运行时预装，按架构出包
  （`mcp-<名>-<版本>-<x64|arm64>.zip`）。
- 安装后运行文件在 `<用户根>\mcp\<名>\`，服务器条目写进用户级 `mcp.json`；用户填写的值明文保存在本机（ADR 0024 第 7.2 节）。
- 条目名与 `skills/`、`plugins/` 下的条目不区分大小写不重名。
