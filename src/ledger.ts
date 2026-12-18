/**
 * The dream ledger: the dream's place in the workspace change record.
 *
 * The record itself (`.dsh-evergreen/changes.jsonl`) is the durable projection of DSH's `dsh-workspace-changes`
 * summaries — see `changes.ts`. This ledger stores only what the dream has done with that record:
 *
 * - `mark`: the change-record sequence the last run's work list was cut at. It is written when a run **starts**, so
 *   anything DSH records while the dream is still working stays newer than the mark and is seen next time.
 * - `pending`: the work list handed to a run but not yet reported. It is cleared only when the dream writes its report,
 *   so an interrupted or crashed run is retried instead of silently losing its work.
 * - `registryAt`: the `domains.json` mtime at the last completed run, so a registry-only change (no document touched)
 *   still wakes the dream, while the dream's own consolidation never wakes it again.
 * - `dreamSession`: the one dedicated dream Session; its own writes are consolidation, never new work.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { memoryDir } from './paths.js'
import { readChanges, registryMtime, type ChangeRecord } from './changes.js'
import { atomicWrite } from './store.js'

const LEDGER_FILE = 'dream-ledger.json'

/** A second `start` this soon after one is a repeated call, not a new run: keep its work list. */
export const RESTART_GUARD_MS = 10 * 60 * 1000

/** What the ledger remembers about one pending change (the comparison excerpt is looked up in the record). */
export type PendingChange = Pick<ChangeRecord, 'seq' | 'path' | 'added' | 'deleted' | 'at' | 'session' | 'turn'>

export interface DreamLedger {
  version: 1
  /** Epoch ms when the current (or last) run began; the heartbeat's age counts from here. */
  runAt: number
  /** Highest change-record sequence already pulled into `pending`. */
  mark: number
  /** Work handed to a run and not yet reported. */
  pending: PendingChange[]
  /** The Session that runs the dream; its own writes are consolidation, never new work. */
  dreamSession?: string
  /** Epoch ms the last run wrote its report. */
  completedAt?: number
  /** domains.json mtime at the last completed run. */
  registryAt?: number
}

function toPending(record: ChangeRecord): PendingChange {
  return {
    seq: record.seq,
    path: record.path,
    added: record.added,
    deleted: record.deleted,
    at: record.at,
    session: record.session,
    turn: record.turn,
  }
}

export async function readLedger(ws: string): Promise<DreamLedger | undefined> {
  let raw: Partial<DreamLedger>
  try {
    raw = JSON.parse(await fs.readFile(path.join(memoryDir(ws), LEDGER_FILE), 'utf8')) as Partial<DreamLedger>
  } catch {
    return undefined
  }
  if (typeof raw?.runAt !== 'number' || typeof raw.mark !== 'number') return undefined
  const pending = Array.isArray(raw.pending)
    ? (raw.pending as Partial<PendingChange>[])
      .filter(item => typeof item?.seq === 'number' && typeof item.path === 'string')
      .map(item => item as PendingChange)
    : []
  return {
    version: 1,
    runAt: raw.runAt,
    mark: raw.mark,
    pending,
    ...(typeof raw.dreamSession === 'string' ? { dreamSession: raw.dreamSession } : {}),
    ...(typeof raw.completedAt === 'number' ? { completedAt: raw.completedAt } : {}),
    ...(typeof raw.registryAt === 'number' ? { registryAt: raw.registryAt } : {}),
  }
}

async function writeLedger(ws: string, ledger: DreamLedger): Promise<void> {
  await atomicWrite(path.join(memoryDir(ws), LEDGER_FILE), `${JSON.stringify(ledger, null, 2)}\n`)
}

/**
 * Everything the dream should look at now: the previous run's unhandled work plus every change-record entry after
 * the mark that came from a Session other than the dream's own. The returned `mark` is the sequence the next start
 * will remember.
 */
export async function mergePending(
  ws: string,
  ledger: DreamLedger | undefined,
): Promise<{ pending: PendingChange[]; mark: number }> {
  const records = await readChanges(ws)
  const known = new Map<number, PendingChange>()
  for (const item of ledger?.pending ?? []) known.set(item.seq, item)
  const mark = ledger?.mark ?? 0
  for (const record of records) {
    if (record.seq <= mark) continue
    if (ledger?.dreamSession !== undefined && record.session === ledger.dreamSession) continue
    known.set(record.seq, toPending(record))
  }
  const maxSeq = records.reduce((max, record) => Math.max(max, record.seq), 0)
  return {
    pending: [...known.values()].sort((left, right) => left.seq - right.seq),
    mark: Math.max(mark, maxSeq),
  }
}

/** The comparison excerpt recorded for one pending change, if the record still holds it. */
export async function pendingDiff(ws: string, seq: number): Promise<string[] | undefined> {
  return (await readChanges(ws)).find(record => record.seq === seq)?.diff
}

/**
 * Record the start of a run: merge the work list, remember the mark, and name the Session that owns the run.
 * The mark moves now — anything recorded from here on is newer than it and will be seen by the next run.
 */
export async function beginDreamRun(
  ws: string,
  sessionId: string,
  now = Date.now(),
): Promise<{ pending: PendingChange[]; ledger: DreamLedger }> {
  const existing = await readLedger(ws)
  const base: DreamLedger = existing ?? { version: 1, runAt: now, mark: 0, pending: [] }
  const scoped: DreamLedger = { ...base, dreamSession: sessionId }
  const { pending, mark } = await mergePending(ws, scoped)
  const ledger: DreamLedger = { ...scoped, runAt: now, mark, pending }
  await writeLedger(ws, ledger)
  return { pending, ledger }
}

/**
 * Record the end of a run: the report was written, so the work list is reported. Also moves the registry mark, so
 * the consolidation's own registry edits are not mistaken for new work. Returns false when there is no ledger.
 */
export async function finishDreamRun(ws: string, now = Date.now()): Promise<boolean> {
  const ledger = await readLedger(ws)
  if (ledger === undefined) return false
  const registryAt = await registryMtime(ws)
  await writeLedger(ws, {
    ...ledger,
    pending: [],
    completedAt: now,
    ...(registryAt === undefined ? {} : { registryAt }),
  })
  return true
}

/** The baseline a repeated `start` hands back, when the run began moments ago. */
export async function recentPending(ws: string): Promise<PendingChange[] | undefined> {
  const ledger = await readLedger(ws)
  if (ledger === undefined || Date.now() - ledger.runAt > RESTART_GUARD_MS) return undefined
  return ledger.pending
}
