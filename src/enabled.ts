/** Per-workspace activation: decide whether the plugin acts in one workspace. */

import os from 'node:os'
import path from 'node:path'
import type { EvergreenConfig, EvergreenConfigInput, WorkspaceActivation } from './types.js'

/**
 * The workspace a plugin condition runs for. Tool `when` conditions and hooks
 * both resolve the session's cwd; a session without one falls back to the
 * process cwd, which is the same fallback the rest of the plugin uses.
 */
export function workspacePathOfAgent(agent: any): string {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

function expandHome(entry: string): string {
  if (entry === '~') return os.homedir()
  if (entry.startsWith('~/')) return path.join(os.homedir(), entry.slice(2))
  return entry
}

function matches(entry: string, target: string): boolean {
  return entry === '*' || path.resolve(expandHome(entry)) === target
}

/**
 * Turn the configured keys into one explicit policy.
 *
 * `enabledWorkspaces` is authoritative when present: `[]` means no workspace,
 * `['*']` means all. The deprecated `workspaces` key keeps its old meaning
 * (empty or `*` meant all) for existing profiles. With neither key, the
 * historical default of all workspaces still applies.
 */
export function resolveWorkspaceActivation(config: EvergreenConfigInput): WorkspaceActivation {
  const enabled = config.enabledWorkspaces !== undefined
    ? config.enabledWorkspaces
    : config.workspaces !== undefined
      ? (config.workspaces.length === 0 ? ['*'] : config.workspaces)
      : ['*']
  return {
    enabled: [...enabled],
    disabled: [...(config.disabledWorkspaces ?? [])],
  }
}

/** Whether one workspace is active under an already-resolved policy. */
export function workspaceEnabled(workspace: string, activation: WorkspaceActivation): boolean {
  const target = path.resolve(workspace)
  if (activation.disabled.some((entry) => matches(entry, target))) return false
  return activation.enabled.some((entry) => matches(entry, target))
}

/** Whether one workspace is active under the mounted plugin's resolved config. */
export function isWorkspaceEnabled(workspace: string, config: EvergreenConfig): boolean {
  return workspaceEnabled(workspace, {
    enabled: config.enabledWorkspaces,
    disabled: config.disabledWorkspaces,
  })
}

/** Convenience condition for tool registration and hooks driven by an Agent. */
export function enabledForAgent(agent: any, config: EvergreenConfig): boolean {
  return isWorkspaceEnabled(workspacePathOfAgent(agent), config)
}
