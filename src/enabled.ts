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
import { isLocalExecution, stateRootOf } from './workspace.js'

export { readActivation, resolveWorkspaceActivation, workspaceEnabled }
export type { ActivationRecord } from './activate.js'

/** The workspace's shared state root for one Agent. */
export function stateRootForAgent(ctx: any, agent: any): string {
  return stateRootOf(ctx, { agent })
}

/** Whether this plugin acts in one workspace: it was activated there, and not deactivated since. */
export function isWorkspaceEnabled(workspace: string): boolean {
  return activationEnabled(workspace)
}

/** Convenience condition for tool registration and hooks driven by an Agent. */
export function enabledForAgent(ctx: any, agent: any): boolean {
  return isLocalExecution(ctx, { agent }) && isWorkspaceEnabled(stateRootForAgent(ctx, agent))
}
