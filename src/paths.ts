/** Workspace-relative path helpers. */

import path from 'node:path'
import type { DomainRecord } from './types.js'

/** Resolve the workspace of the session behind a tool execution or agent. */
export function workspaceOf(exec: any): string {
  const cwd = exec?.agent?.session?.header?.cwd ?? exec?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

/** Plugin state directory inside a workspace. */
export function memoryDir(ws: string): string {
  return path.join(ws, '.dsh', 'memory')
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

/** The domain whose roots contain `cwd`, if any: this session's home domain. */
export function homeDomainOf(domains: DomainRecord[], ws: string, cwd: string): DomainRecord | undefined {
  return domains.find(domain => domain.roots.some(root => isWithin(ws, cwd, root)))
}
