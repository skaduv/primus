import { resolve } from "node:path";
import type { NextConfig } from "next";

const obfuscate = process.env.PRIMUS_OBFUSCATE === "1";
const repoRoot = resolve(import.meta.dirname, "../..");

// 第 16.1.1 节、ADR 0028：Next.js 只作为带路由的 React 构建工具使用，静态导出后由 Tauri 密封打包。
// 仅在 PRIMUS_OBFUSCATE=1（配合 next build --webpack）时挂载自研源码级后置混淆加载器与 removeConsole，
// 保持开发模式（pnpm dev / pnpm dev:web）与默认构建零退化。
const nextConfig: NextConfig = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  productionBrowserSourceMaps: false,
  ...(obfuscate
    ? {
        compiler: {
          removeConsole: { exclude: ["error"] },
        },
        webpack(config, { isServer }) {
          if (!isServer) {
            config.module.rules.push({
              test: /\.[cm]?[jt]sx?$/,
              enforce: "post",
              include: [
                resolve(repoRoot, "apps/desktop/src"),
                resolve(repoRoot, "packages/protocol/src"),
                resolve(repoRoot, "packages/ui/src"),
              ],
              exclude: [/node_modules/, /\.(test|spec|worker)\.[cm]?[jt]sx?$/, /\.d\.ts$/],
              use: [
                {
                  loader: resolve(repoRoot, "scripts/frontend-obfuscate-loader.cjs"),
                },
              ],
            });
          }
          return config;
        },
      }
    : {}),
};

export default nextConfig;
