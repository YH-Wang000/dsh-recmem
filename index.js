/**
 * 插件入口（Host 半）。
 *
 * 这里只做一件事：从 DSH 安装目录解析 `defineDomain`，注入给 wire()。
 * 拆开的原因是 `@deepseek-ai/dsh-storage-domain` 只在 DSH 运行时可用，
 * 而 wire() 与全部纯逻辑要能在 `node --test` 里跑（不需要启动 DSH）。
 *
 * Host 半负责：摄取、巩固、检索、摘要、命令、工具。
 * Client 半（client.js）负责：会话标题旁的配置面板。
 */
import { Config } from './src/config.js'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { inject, wire } from './src/plugin.js'

export { Config, inject }

/**
 * Host-only bundle entry. The DSH-specific `defineDomain` is resolved from the
 * installation here (bundled packages resolve from dsh, not from the profile),
 * and injected into the wiring so the wiring itself stays unit-testable.
 */
export function apply(ctx, config) {
  wire(ctx, config, { defineDomain })
}
