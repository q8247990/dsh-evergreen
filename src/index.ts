/** dsh-evergreen — evergreen workspace memory for DeepSeek Harness. */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { installHooks } from './hooks.js'
import { installChangeRecorder } from './changes.js'
import { registerTools } from './tools.js'
import { resolveWorkspaceActivation } from './enabled.js'
import type { EvergreenConfig, EvergreenConfigInput } from './types.js'

/** Plugin name registered with the Loader. */
export const name = 'dsh-evergreen'

/** Host services this plugin consumes; dreams and teams mount when their services exist. */
export const inject = ['tools']

export const Config = z.object({
  hintEnabled: z.boolean().default(true).description('读前新鲜度提示'),
  gateEnabled: z.boolean().default(true).description('没有被任何领域覆盖的写入自动转提案'),
  historyEnabled: z.boolean().default(true).description('领域内写入成功后追加 history 行'),
  enabledWorkspaces: z.array(z.string()).description(
    '显式启用的工作区（绝对路径；["*"] 表示全部，[] 表示一个都不启用）。省略时：有旧键 workspaces 就按旧语义，否则全部启用',
  ),
  disabledWorkspaces: z.array(z.string()).default([]).description(
    '显式禁用的工作区（绝对路径；"*" 表示全部禁用）。优先于 enabledWorkspaces',
  ),
  workspaces: z.array(z.string()).description(
    '已弃用，请改用 enabledWorkspaces。旧语义：留空或 ["*"] 表示全部，否则只启用列出的工作区',
  ),
})

export function apply(ctx: Context, config: EvergreenConfigInput = {}): void {
  const activation = resolveWorkspaceActivation(config)
  const settings: EvergreenConfig = {
    hintEnabled: config.hintEnabled ?? true,
    gateEnabled: config.gateEnabled ?? true,
    historyEnabled: config.historyEnabled ?? true,
    enabledWorkspaces: activation.enabled,
    disabledWorkspaces: activation.disabled,
  }
  registerTools(ctx, settings)
  installHooks(ctx, settings)
  installChangeRecorder(ctx, settings)
}

export default { name, inject, Config, apply }
