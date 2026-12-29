/**
 * Per-Agent gating for the tools that exist only in an activated workspace.
 *
 * DSH 0.3 removed `ctx.tools.register(tool, { when })`. The replacement is an
 * `AgentToolRegistry`: every gated tool is registered here once, the registry is
 * included into `ctx.tools`, and the per-Agent list of visible names carries the
 * condition. The list is applied when an Agent is created, whenever the workspace
 * activation changes, and once at load after all registrations complete — Agents
 * that predate this plugin get no creation event.
 */

import type { Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { enabledForAgent } from './enabled.js'

export interface GatedToolRegistry {
  /** Register one gated tool; the plugin's disposal removes it again. */
  register: (definition: ToolDefinition) => void
  /** Re-evaluate every live Agent — call after the activation state changes. */
  revalidate: () => void
  /** Include the registry and grant the tools to enabled Agents. Call once, after all registrations. */
  mount: () => void
}

export function createGatedTools(ctx: Context): GatedToolRegistry {
  const registry = new AgentToolRegistry()
  const names: string[] = []
  let mounted = false

  const register = (definition: ToolDefinition): void => {
    names.push(definition.name)
    ctx.effect(() => {
      const dispose = registry.register(definition)
      if (mounted) revalidate()
      return () => {
        dispose()
        const index = names.indexOf(definition.name)
        if (index >= 0) names.splice(index, 1)
        if (mounted) revalidate()
      }
    })
  }

  const apply = (agent: any): void => {
    try {
      registry.set(agent, enabledForAgent(ctx, agent) ? [...names] : [])
    } catch {
      // An Agent disposed between listing and setting has nothing left to show.
    }
  }

  const revalidate = (): void => {
    let agents: any[]
    try {
      agents = ctx.agents.list()
    } catch {
      // The Agent registry may already be gone while this plugin unloads.
      return
    }
    for (const agent of agents) apply(agent)
  }

  const mount = (): void => {
    ctx.effect(() => () => { mounted = false }, 'dsh-evergreen: gated tools unload')
    // Including after registration lets a name conflict fail this plugin at load.
    ctx.tools.include(registry)
    ctx.on('agent/created', ({ agent }) => {
      apply(agent)
      return undefined
    })
    mounted = true
    revalidate()
  }

  return { register, revalidate, mount }
}
