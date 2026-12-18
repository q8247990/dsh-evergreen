/**
 * The workspace's knowledge-change record: a durable projection of DSH's `dsh-workspace-changes` turn summaries.
 *
 * DSH already watches every top-level turn, snapshots the working tree before and after it (plus whole-file captures
 * around file-tool edits outside a repository), announces the changed files with a `workspace/changes` Session event,
 * and serves the per-file turn-start/turn-end comparison through `ctx.workspaceChanges`. It keeps those summaries and
 * comparisons only while that Session lives, and the dream must be able to answer "what changed since the last run"
 * long after that — so when a summary is announced we copy the knowledge files it reports (path, line counts, and a
 * bounded comparison excerpt) into `.dsh-evergreen/changes.jsonl`. That record is the only change source the dream
 * consults; the ledger only remembers how far into it the last run has looked.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import { isWorkspaceEnabled } from './enabled.js'
import { displayPath, isInside, memoryDir } from './paths.js'
import { atomicWrite, domainForPath, readDomains } from './store.js'
import type { EvergreenConfig } from './types.js'

export const CHANGES_FILE = 'changes.jsonl'

/** How many entries the record keeps; older ones are dropped in one rewrite. */
const MAX_ENTRIES = 400
/** Bounds for the comparison excerpt stored with one entry. */
const MAX_DIFF_LINES = 60
const MAX_DIFF_CHARS = 6000

/** One changed knowledge file as the workspace-changes record reported it. */
export interface ChangeRecord {
  /** Sequence number in this record, increasing; the ledger's cursor is one of these. */
  seq: number
  /** When the record was written (epoch ms); the turn ended shortly before. */
  at: number
  /** Session that made the turn. */
  session: string
  /** Top-level turn number inside that session. */
  turn: number
  /** Workspace-relative path. */
  path: string
  added: number
  deleted: number
  /** Bounded unified-diff excerpt: hunk headers and `+`/`-`/space lines. Absent when no comparison was served. */
  diff?: string[]
  /** The comparison was cut to the bounds above, or DSH degraded it to a whole-file replacement. */
  diffTruncated?: true
}

/** The part of a DSH `workspaceChanges` summary this record reads. */
interface ChangesSummaryLike {
  turn?: number
  cwd?: string
  files: Array<{ path: string; added: number; deleted: number; binary?: true; oversized?: true }>
}

interface FileDiffLike {
  kind: string
  hunks?: Array<{ oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }>
  coarse?: boolean
}

/** The minimal `workspaceChanges` service surface the change record reads. */
interface WorkspaceChangesLike {
  summary(sessionId: string, seq: number): ChangesSummaryLike | undefined
  diff(sessionId: string, seq: number, index: number, signal: AbortSignal): Promise<FileDiffLike | undefined>
}

function serviceOf(ctx: Context): WorkspaceChangesLike | undefined {
  try {
    return ctx.get('workspaceChanges') as WorkspaceChangesLike | undefined
  } catch {
    return undefined
  }
}

async function statMtime(file: string): Promise<number | undefined> {
  try {
    return (await fs.stat(file)).mtimeMs
  } catch {
    return undefined
  }
}

/** True for the files whose change is work for the dream: domain documents and the registry itself. */
async function isKnowledgeFile(ws: string, abs: string, domains: Awaited<ReturnType<typeof readDomains>>): Promise<boolean> {
  const rel = displayPath(ws, abs)
  if (rel === displayPath(ws, path.join(memoryDir(ws), 'domains.json'))) return true
  if (!rel.endsWith('.md')) return false
  return domainForPath(domains, ws, abs) !== undefined
}

async function diffExcerpt(
  service: WorkspaceChangesLike,
  sessionId: string,
  seq: number,
  index: number,
): Promise<{ diff?: string[]; diffTruncated?: true }> {
  let result: FileDiffLike | undefined
  try {
    result = await service.diff(sessionId, seq, index, AbortSignal.timeout(3000))
  } catch {
    return {}
  }
  if (result === undefined) return {}
  if (result.kind !== 'text') return { diff: [`[${result.kind}]`] }
  const lines: string[] = []
  let chars = 0
  let truncated = false
  for (const hunk of result.hunks ?? []) {
    for (const line of [
      `@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@`,
      ...hunk.lines,
    ]) {
      if (lines.length >= MAX_DIFF_LINES || chars + line.length > MAX_DIFF_CHARS) {
        truncated = true
        break
      }
      lines.push(line)
      chars += line.length + 1
    }
    if (truncated) break
  }
  if (result.coarse === true) truncated = true
  return {
    ...(lines.length > 0 ? { diff: lines } : {}),
    ...(truncated ? { diffTruncated: true } : {}),
  }
}

/** Serialize record rewrites per workspace: two Sessions' turns can end at once. */
const writeChains = new Map<string, Promise<void>>()

function serialize(ws: string, task: () => Promise<void>): Promise<void> {
  const previous = writeChains.get(ws) ?? Promise.resolve()
  const next = previous.then(task, task)
  writeChains.set(ws, next.catch(() => {}))
  return next
}

/** Read the whole change record, tolerating an unreadable line rather than losing the rest. */
export async function readChanges(ws: string): Promise<ChangeRecord[]> {
  let text: string
  try {
    text = await fs.readFile(path.join(memoryDir(ws), CHANGES_FILE), 'utf8')
  } catch {
    return []
  }
  const records: ChangeRecord[] = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      const parsed = JSON.parse(line) as Partial<ChangeRecord>
      if (typeof parsed.seq === 'number' && typeof parsed.path === 'string') {
        records.push(parsed as ChangeRecord)
      }
    } catch {
      // A torn line costs that one entry, not the record.
    }
  }
  return records
}

/** Copy one turn's knowledge-file changes into the record. */
async function captureTurn(
  service: WorkspaceChangesLike,
  ws: string,
  sessionId: string,
  eventSeq: number,
  turnFromEvent: number,
): Promise<void> {
  const summary = service.summary(sessionId, eventSeq)
  if (summary === undefined) return
  const domains = await readDomains(ws)
  const base = summary.cwd ?? ws
  const entries: ChangeRecord[] = []
  for (const [index, file] of summary.files.entries()) {
    const abs = path.isAbsolute(file.path) ? file.path : path.resolve(base, file.path)
    if (!isInside(ws, abs)) continue
    if (!(await isKnowledgeFile(ws, abs, domains))) continue
    entries.push({
      seq: 0,
      at: Date.now(),
      session: sessionId,
      turn: summary.turn ?? turnFromEvent,
      path: displayPath(ws, abs),
      added: file.added,
      deleted: file.deleted,
      ...(await diffExcerpt(service, sessionId, eventSeq, index)),
    })
  }
  if (entries.length === 0) return
  // Sequence assignment happens under the serialized rewrite, so concurrent turns cannot collide. DSH says a later
  // event for one turn supersedes its earlier one, so do the same here rather than listing the same change twice.
  await serialize(ws, async () => {
    const existing = (await readChanges(ws))
      .filter(record => !(record.session === sessionId && record.turn === entries[0]!.turn))
    let next = existing.reduce((max, record) => Math.max(max, record.seq), 0)
    const numbered = entries.map(entry => ({ ...entry, seq: (next += 1) }))
    const kept = [...existing, ...numbered].slice(-MAX_ENTRIES)
    await atomicWrite(
      path.join(memoryDir(ws), CHANGES_FILE),
      `${kept.map(entry => JSON.stringify(entry)).join('\n')}\n`,
    )
  })
}

/**
 * Listen for DSH's per-turn change announcements and record the knowledge-file part of each.
 *
 * The summary is only stored by dsh-workspace-changes right after it appends the event, so the lookup is deferred to
 * a microtask. Recording never throws into the Session that appended the event.
 */
export function installChangeRecorder(ctx: Context, settings: EvergreenConfig): void {
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    if ((event as { type: string }).type !== 'workspace/changes') return
    const ws = session?.header?.cwd
    if (typeof ws !== 'string' || ws.length === 0) return
    if (!isWorkspaceEnabled(ws, settings)) return
    const service = serviceOf(ctx)
    if (service === undefined) return
    const turn = (event.data as { turn?: number } | undefined)?.turn ?? 0
    queueMicrotask(() => {
      void captureTurn(service, ws, session.id, event.seq, turn).catch(() => {})
    })
  }), 'dsh-evergreen: knowledge change record')
}

/** Registry mtime at `file`, or undefined when it does not exist. */
export async function registryMtime(ws: string): Promise<number | undefined> {
  return statMtime(path.join(memoryDir(ws), 'domains.json'))
}
