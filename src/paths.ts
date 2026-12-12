/** Workspace-relative path helpers. */

import { existsSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import path from 'node:path'

const STATE_DIR = '.dsh-evergreen'

/** A legacy directory counts as ours only when it carries our registry or dream record. */
function legacyLooksLikeOurs(dir: string): boolean {
  return existsSync(path.join(dir, 'domains.json')) || existsSync(path.join(dir, 'dream.json'))
}

/** Drop the old generated index (if any) from a freshly migrated state directory. */
function dropLegacyIndex(dir: string): void {
  try {
    const legacyIndex = path.join(dir, 'index.md')
    if (readFileSync(legacyIndex, 'utf8').startsWith('# Evergreen index')) unlinkSync(legacyIndex)
  } catch {
    // No legacy index: nothing to remove.
  }
}

/**
 * Plugin state directory inside a workspace: `<ws>/.dsh-evergreen`.
 *
 * Earlier releases used `<ws>/.dsh/dsh-evergreen` and, before that,
 * `<ws>/.dsh/memory`. Move one of those once, but only when it contains our
 * registry or dream record, so a generic `memory` directory owned by another
 * plugin is never stolen. If the rename fails, keep using the legacy path so
 * no state is lost.
 */
export function memoryDir(ws: string): string {
  const dir = path.join(ws, STATE_DIR)
  const legacyDirs = [
    path.join(ws, '.dsh', 'dsh-evergreen'),
    path.join(ws, '.dsh', 'memory'),
  ]
  for (const legacy of legacyDirs) {
    if (existsSync(dir) || !existsSync(legacy) || !legacyLooksLikeOurs(legacy)) continue
    try {
      renameSync(legacy, dir)
    } catch {
      return legacy
    }
    dropLegacyIndex(dir)
    break
  }
  return dir
}

/** Domain documents for new workspaces: `<ws>/.dsh-evergreen/docs`. */
export function docsDir(ws: string): string {
  return path.join(memoryDir(ws), 'docs')
}

/** Resolve the workspace of the session behind a tool execution or agent. */
export function workspaceOf(exec: any): string {
  const cwd = exec?.agent?.session?.header?.cwd ?? exec?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

/** Resolve a workspace-relative path, rejecting escapes outside the workspace. */
export function resolveInWorkspace(ws: string, relative: string): string | undefined {
  const abs = path.resolve(ws, relative)
  return isInside(ws, abs) ? abs : undefined
}

/** True when `abs` is the workspace root or sits below it. */
export function isInside(ws: string, abs: string): boolean {
  const rel = path.relative(ws, abs)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** True when `target` equals `scope` or sits below it (both resolved against `ws`). */
export function isWithin(ws: string, target: string, scope: string): boolean {
  const absTarget = path.resolve(ws, target)
  const absScope = path.resolve(ws, scope)
  if (absTarget === absScope) return true
  return absTarget.startsWith(absScope + path.sep)
}

/** Workspace-relative display form of a path. */
export function displayPath(ws: string, target: string): string {
  const rel = path.relative(ws, path.resolve(ws, target))
  return rel.length > 0 ? rel : '.'
}
