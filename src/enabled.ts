/** Per-workspace activation: decide whether the plugin acts in one workspace. */

import os from 'node:os'
import path from 'node:path'
import type { EvergreenConfig } from './types.js'

/**
 * The workspace a plugin condition runs for. Tool `when` conditions and hooks
 * both resolve the session's cwd; a session without one falls back to the
 * process cwd, which is the same fallback the rest of the plugin uses.
 */
export function workspacePathOfAgent(agent: any): string {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

/**
 * Whether this workspace opted in. An empty list — or `'*'` — means every
 * workspace (the historical behaviour); otherwise the list is an exact,
 * path-resolved allowlist of workspace directories.
 */
function expandHome(entry: string): string {
  if (entry === '~') return os.homedir()
  if (entry.startsWith('~/')) return path.join(os.homedir(), entry.slice(2))
  return entry
}

export function workspaceEnabled(workspace: string, workspaces: readonly string[]): boolean {
  if (workspaces.length === 0 || workspaces.includes('*')) return true
  const target = path.resolve(workspace)
  return workspaces.some((entry) => entry !== '*' && path.resolve(expandHome(entry)) === target)
}

/** Convenience condition for tool registration and hooks driven by an Agent. */
export function enabledForAgent(agent: any, config: EvergreenConfig): boolean {
  return workspaceEnabled(workspacePathOfAgent(agent), config.workspaces)
}
