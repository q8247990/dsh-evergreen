/** dsh-evergreen — evergreen workspace memory for DeepSeek Harness. */

import z from '@deepseek-ai/schemastery'
import { installHooks } from './hooks.js'
import { registerTools } from './tools.js'
import type { EvergreenConfig } from './types.js'

export const name = 'dsh-evergreen'
export const inject = ['tools']

export const Config = z.object({
  hintEnabled: z.boolean().default(true).description('读前新鲜度提示'),
  gateEnabled: z.boolean().default(true).description('领域写权之外写入时询问'),
})

export function apply(ctx: any, config: Partial<EvergreenConfig> = {}): void {
  const settings: EvergreenConfig = {
    hintEnabled: config.hintEnabled ?? true,
    gateEnabled: config.gateEnabled ?? true,
  }
  registerTools(ctx)
  installHooks(ctx, settings)
}

export default { name, inject, Config, apply }
