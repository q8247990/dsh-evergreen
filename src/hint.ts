/** Per-session read set and the one-line freshness hint built from it. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { displayPath, isInside, workspaceOf } from './paths.js'
import { clock } from './time.js'

/** Session → (absolute file path → mtime at read time). Lives no longer than the session. */
const readSets = new WeakMap<object, Map<string, number>>()

export interface Change {
  rel: string
  /** `11:07`, or `已不存在` when the file disappeared. */
  time: string
}

function readSetOf(session: object): Map<string, number> {
  let set = readSets.get(session)
  if (!set) {
    set = new Map()
    readSets.set(session, set)
  }
  return set
}

/** Remember that this session loaded `abs` at `mtimeMs`. */
export function recordRead(session: object, abs: string, mtimeMs: number): void {
  readSetOf(session).set(abs, mtimeMs)
}

/** Forget a file the session itself just wrote: its own change is not news. */
export function forgetRead(session: object, abs: string): void {
  readSetOf(session).delete(abs)
}

function clip(text: string, max = 40): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** One line, at most 120 characters, never a diff. */
export function formatHint(changes: Change[], total = changes.length): string {
  const line = changes.length === 1 && total === 1
    ? `[常青] ${changes[0]!.rel} 已在 ${changes[0]!.time} 更新；需要最新内容请重读。`
    : `[常青] ${total} 个已读文件有更新：${changes.map(change => `${change.rel}(${change.time})`).join('、')}；请重读。`
  if (line.length <= 120) return line
  const compact = total === 1
    ? `[常青] ${clip(changes[0]!.rel, 24)} 已更新（${changes[0]!.time}）；请重读。`
    : `[常青] ${total} 个已读文件有更新；需要最新内容请重读。`
  return compact.length <= 120 ? compact : '[常青] 已读文件有更新；需要最新内容请重读。'
}

/**
 * Look for files this session read whose mtime moved. Reported entries leave
 * the read set, so one change is announced exactly once per session.
 */
export async function takeHint(session: object, ws: string): Promise<string | undefined> {
  const set = readSetOf(session)
  if (set.size === 0) return undefined
  const changes: Change[] = []
  let total = 0
  for (const [abs, seenMtime] of set) {
    let mtime: number
    try {
      mtime = (await fs.stat(abs)).mtimeMs
    } catch {
      total += 1
      changes.push({ rel: displayPath(ws, abs), time: '已不存在' })
      set.delete(abs)
      continue
    }
    if (mtime > seenMtime) {
      total += 1
      changes.push({ rel: displayPath(ws, abs), time: clock(mtime) })
      set.delete(abs)
    }
  }
  if (changes.length === 0) return undefined
  return formatHint(changes.slice(0, 3), total)
}

/** Resolve a tool-supplied target against the workspace; undefined outside it. */
export function absoluteTarget(ws: string, target: string): string | undefined {
  const abs = path.resolve(ws, target)
  return isInside(ws, abs) ? abs : undefined
}

/** Workspace of an agent, for callers holding an Agent rather than an execution. */
export function workspaceOfAgent(agent: any): string {
  return workspaceOf({ agent })
}
