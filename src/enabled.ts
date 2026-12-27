/**
 * Per-workspace activation, as asked by the rest of the plugin.
 *
 * The decision itself lives in `activate.ts` (`.dsh-evergreen/activation.json`). This module is
 * only the seam: resolve the workspace a condition runs for, then ask that marker.
 */

import {
  activationEnabled,
  readActivation,
  resolveWorkspaceActivation,
  workspaceEnabled,
} from './activate.js'

export { readActivation, resolveWorkspaceActivation, workspaceEnabled }
export type { ActivationRecord } from './activate.js'

/**
 * The workspace a plugin condition runs for. Tool `when` conditions and hooks
 * both resolve the session's cwd; a session without one falls back to the
 * process cwd, which is the same fallback the rest of the plugin uses.
 */
export function workspacePathOfAgent(agent: any): string {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

/** Whether this plugin acts in one workspace: it was activated there, and not deactivated since. */
export function isWorkspaceEnabled(workspace: string): boolean {
  return activationEnabled(workspace)
}

/** Convenience condition for tool registration and hooks driven by an Agent. */
export function enabledForAgent(agent: any): boolean {
  return isWorkspaceEnabled(workspacePathOfAgent(agent))
}
