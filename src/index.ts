/** dsh-evergreen — evergreen workspace memory for DeepSeek Harness. */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { installHooks } from './hooks.js'
import { installChangeRecorder } from './changes.js'
import { registerTools } from './tools.js'
import { legacyScopePolicy, setLegacyActivation } from './activate.js'
import type { EvergreenConfig, EvergreenConfigInput } from './types.js'

/** Plugin name registered with the Loader. */
export const name = 'dsh-evergreen'

/** Host services this plugin consumes; dreams and teams mount when their services exist. */
export const inject = ['tools', 'agents']

export const Config = z.object({
  hintEnabled: z.boolean().default(true).description('读前新鲜度提示'),
  gateEnabled: z.boolean().default(true).description('没有被任何领域覆盖的写入自动转提案'),
  historyEnabled: z.boolean().default(true).description('领域内写入成功后追加 history 行'),
  // Kept only so an existing profile still loads. They decide nothing: the scope is the
  // workspace's own `.dsh-evergreen/activation.json`, changed with `evergreen_activate`.
  // The single exception is the one-time import — see `activate.ts` and `docs/SCOPE.md`.
  enabledWorkspaces: z.array(z.string()).description(
    '已弃用，不再决定范围。范围只记在工作区自己的 .dsh-evergreen/activation.json'
    + '（说一句「给这个项目开一份项目记忆」就是接入，「这个项目别再记了」就是停用）。'
    + '这里的内容只用来判断某个已经在使用的工作区「以前是不是生效的」，是的话自动补上接入标记。'
    + '想让这台机器上都不开：在插件页关掉本组合包。下个 minor 删除。',
  ),
  disabledWorkspaces: z.array(z.string()).description('已弃用，见 enabledWorkspaces；同样只参与一次性的迁移。'),
  workspaces: z.array(z.string()).description(
    '已弃用（旧语义：留空或 ["*"] 表示全部，否则只启用列出的工作区）。见 enabledWorkspaces。',
  ),
})

export function apply(ctx: Context, config: EvergreenConfigInput = {}): void {
  // Hand the deprecated lists to the one-time import, and only that. `undefined` means "the
  // profile never set a scope", which is what `activate.ts` reads as the old default: all-on.
  setLegacyActivation(legacyScopePolicy(config))

  const settings: EvergreenConfig = {
    hintEnabled: config.hintEnabled ?? true,
    gateEnabled: config.gateEnabled ?? true,
    historyEnabled: config.historyEnabled ?? true,
  }
  registerTools(ctx)
  installHooks(ctx, settings)
  installChangeRecorder(ctx)
}

export default { name, inject, Config, apply }
