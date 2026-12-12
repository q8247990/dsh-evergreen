/** dsh-evergreen — evergreen workspace memory for DeepSeek Harness. */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { installHooks } from './hooks.js'
import { registerTools } from './tools.js'
import type { EvergreenConfig } from './types.js'

/** Plugin name registered with the Loader. */
export const name = 'dsh-evergreen'

/** Host services this plugin consumes; dreams and teams mount when their services exist. */
export const inject = ['tools']

export const Config = z.object({
  hintEnabled: z.boolean().default(true).description('读前新鲜度提示'),
  gateEnabled: z.boolean().default(true).description('没有被任何领域覆盖的写入自动转提案'),
  historyEnabled: z.boolean().default(true).description('领域内写入成功后追加 history 行'),
  workspaces: z.array(z.string()).default([]).description('只在列出的工作区生效（绝对路径；留空或填 * 表示全部）'),
})

export function apply(ctx: Context, config: Partial<EvergreenConfig> = {}): void {
  const settings: EvergreenConfig = {
    hintEnabled: config.hintEnabled ?? true,
    gateEnabled: config.gateEnabled ?? true,
    historyEnabled: config.historyEnabled ?? true,
    workspaces: config.workspaces ?? [],
  }
  registerTools(ctx, settings)
  installHooks(ctx, settings)
}

export default { name, inject, Config, apply }
