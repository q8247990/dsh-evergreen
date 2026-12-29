/** Per-session read set and the one-line freshness hint built from it. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { displayPath, isInside } from './paths.js'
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
  const only = changes[0]!
  if (changes.length === 1 && total === 1) {
    const line = only.time === '已不存在'
      ? `[常青] ${only.rel} 已不存在（可能被删除或移动）。`
      : `[常青] ${only.rel} 已在 ${only.time} 更新；需要最新内容请重读。`
    if (line.length <= 120) return line
  }
  const line = `[常青] ${total} 个已读文件有更新：${
    changes.map(change => `${change.rel}(${change.time})`).join('、')
  }；请重读。`
  if (line.length <= 120) return line
  const compact = total === 1
    ? `[常青] ${clip(only.rel, 24)} 已更新（${only.time}）；请重读。`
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

/**
 * Resolve a tool-supplied target against the Session's current working directory, but only keep
 * it when it lands inside the workspace's state root. `base` defaults to `ws` for older callers.
 */
export function absoluteTarget(ws: string, target: string, base: string = ws): string | undefined {
  const abs = path.resolve(base, target)
  return isInside(ws, abs) ? abs : undefined
}
