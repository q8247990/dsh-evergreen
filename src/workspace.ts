/**
 * DSH workspace identity and the directory a Session's tools actually run in.
 *
 * Two different paths are needed now:
 *
 * - **State root** — where `.dsh-evergreen/` and `AGENTS.local.md` live. It follows the DSH
 *   workspace (0.4+), so every Session in one workspace shares one knowledge state. Without a
 *   workspace registry it falls back to the Session's original project directory.
 * - **Working directory** — where relative tool paths resolve. It follows the Session's current
 *   working directory when that service exists, because DSH resolves file-tool arguments there.
 *
 * The two services are optional so the plugin still loads in minimal/Host compositions.
 */

import { existsSync, readFileSync, renameSync } from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { OVERLAY_MARKER } from './index-gen.js'

function service(ctx: Context, name: string): any {
  try {
    return (ctx as any).get?.(name)
  } catch {
    return undefined
  }
}

/** The Session behind a tool execution or an Agent-shaped subject. */
export function sessionOf(subject: any): any {
  return subject?.agent?.session ?? subject?.session
}

export function sessionIdOf(subject: any): string | undefined {
  const id = sessionOf(subject)?.header?.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

export function headerCwdOf(subject: any): string | undefined {
  const cwd = sessionOf(subject)?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
}

/** The Workspace a Session belongs to, when the host has the 0.4 workspace registry. */
export function workspaceOfSession(ctx: Context, subject: any): any {
  const registry = service(ctx, 'workspaceRegistry')
  const id = sessionIdOf(subject)
  if (!registry || id === undefined || typeof registry.resolveBySession !== 'function') return undefined
  try {
    return registry.resolveBySession(id)
  } catch {
    return undefined
  }
}

function isVersion3Workspace(workspace: any): boolean {
  return typeof workspace?.id === 'string' && typeof workspace?.defaultEnvironmentId === 'string'
}

function workspaceMainDirectory(ctx: Context, workspace: any): string | undefined {
  const registry = service(ctx, 'workspaceRegistry')
  const environments = registry?.environments
  if (!environments || typeof environments.mainDirectory !== 'function') return undefined
  try {
    const directory = environments.mainDirectory(workspace.defaultEnvironmentId)
    return typeof directory === 'string' && directory.length > 0 ? path.resolve(directory) : undefined
  } catch {
    return undefined
  }
}

function hasState(directory: string): boolean {
  try {
    if (existsSync(path.join(directory, '.dsh-evergreen'))) return true
    return readFileSync(path.join(directory, 'AGENTS.local.md'), 'utf8').startsWith(OVERLAY_MARKER)
  } catch {
    return false
  }
}

/**
 * Move a legacy per-directory state root to the workspace's main directory. Renaming the whole
 * directory keeps every knowledge file, proposal, and activation marker intact; if the move cannot
 * land, the caller keeps the legacy directory rather than losing the state.
 */
function adoptLegacyState(legacy: string, main: string): boolean {
  let moved = false
  const sourceState = path.join(legacy, '.dsh-evergreen')
  const targetState = path.join(main, '.dsh-evergreen')
  if (existsSync(sourceState) && !existsSync(targetState)) {
    try {
      renameSync(sourceState, targetState)
      moved = true
    } catch {
      // Cross-device, read-only, or a racing move: leave the legacy state where it is.
    }
  }
  const sourceOverlay = path.join(legacy, 'AGENTS.local.md')
  const targetOverlay = path.join(main, 'AGENTS.local.md')
  try {
    if (readFileSync(sourceOverlay, 'utf8').startsWith(OVERLAY_MARKER) && !existsSync(targetOverlay)) {
      renameSync(sourceOverlay, targetOverlay)
      moved = true
    }
  } catch {
    // No generated overlay, or it could not move.
  }
  return moved
}

/**
 * The workspace-rooted state directory. A 0.4 Workspace owns the environment its Sessions start
 * in, so its main directory is the shared state root. If a legacy Session stored state in its
 * original project directory before the workspace gained a different main directory, move that
 * state once into the main directory; if the move cannot land, keep using the legacy directory
 * rather than silently orphaning it.
 */
export function stateRootOf(ctx: Context, subject: any): string {
  const workspace = workspaceOfSession(ctx, subject)
  const main = workspace ? workspaceMainDirectory(ctx, workspace) : undefined
  const header = headerCwdOf(subject)
  if (main !== undefined) {
    if (!existsSync(main)) return header !== undefined ? path.resolve(header) : main
    if (header !== undefined && path.resolve(header) !== main && !hasState(main) && hasState(header)) {
      return adoptLegacyState(path.resolve(header), main) ? main : path.resolve(header)
    }
    return main
  }
  return header !== undefined ? path.resolve(header) : process.cwd()
}

/** The directory relative file-tool arguments resolve against right now. */
export function workingDirectoryOf(ctx: Context, subject: any): string {
  const workingDirectory = service(ctx, 'workingDirectory')
  const host = executionHostOf(ctx, subject)
  if (host && typeof host.cwd === 'string' && host.cwd.length > 0) return path.resolve(host.cwd)
  if (workingDirectory && typeof workingDirectory.get === 'function') {
    try {
      const directory = workingDirectory.get(sessionOf(subject))
      if (typeof directory === 'string' && directory.length > 0) return path.resolve(directory)
    } catch {
      // Fall through to the Session's original project directory.
    }
  }
  const header = headerCwdOf(subject)
  return header !== undefined ? path.resolve(header) : process.cwd()
}

/** The non-local execution host a Session's tool calls currently target, if any. */
export function executionHostOf(ctx: Context, subject: any): any {
  const workingDirectory = service(ctx, 'workingDirectory')
  if (!workingDirectory || typeof workingDirectory.host !== 'function') return undefined
  try {
    return workingDirectory.host(sessionOf(subject))
  } catch {
    return undefined
  }
}

/** The plugin's path-level gate and freshness tracking only read and write the local machine. */
export function isLocalExecution(ctx: Context, subject: any): boolean {
  return executionHostOf(ctx, subject) === undefined
}

/**
 * The DSH workspace id a new scheduled Session should join. The caller's Session is authoritative;
 * a Session that belongs to no workspace may still name one when exactly one workspace starts in
 * the state root. DSH 0.3 workspaces have no `defaultEnvironmentId`, and its Schedule API has no
 * `workspaceId`; both cases return undefined and the caller keeps the 0.3 `cwd` form.
 */
export async function workspaceIdOf(ctx: Context, subject: any, stateRoot: string): Promise<string | undefined> {
  const current = workspaceOfSession(ctx, subject)
  if (isVersion3Workspace(current)) return String(current.id)
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry || typeof registry.findByMainDirectory !== 'function') return undefined
  try {
    const found = await registry.findByMainDirectory(stateRoot)
    return Array.isArray(found) && found.length === 1 && isVersion3Workspace(found[0])
      ? String(found[0].id)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Best-effort repair for a dream Session that predates the 0.4 workspaceId target: the schedule
 * task already points to an existing ungrouped Session, so attach it to the workspace when the
 * registry accepts it. Failure is harmless; the next delivery still runs.
 */
export async function ensureWorkspaceMembership(
  ctx: Context,
  workspaceId: string,
  sessionId: string,
): Promise<void> {
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry || typeof registry.resolveBySession !== 'function' || typeof registry.get !== 'function') return
  try {
    if (registry.resolveBySession(sessionId) !== undefined) return
    const workspace = registry.get(workspaceId)
    if (workspace && typeof workspace.attachSession === 'function') {
      await workspace.attachSession(sessionId)
    }
  } catch {
    // A Session that is gone, or owned elsewhere, is not a reason to fail the tool.
  }
}
