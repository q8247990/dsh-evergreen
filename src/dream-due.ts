/**
 * Should the dream run, and if so, what is its work list?
 *
 * Answered from the workspace change record (`changes.ts` — DSH's per-turn `workspace-changes` summaries projected
 * down to knowledge files) and the dream ledger (`ledger.ts` — the mark into that record). There is no filesystem
 * sweep and no second mtime snapshot: "nothing in the record after the mark, and the registry unchanged" is the whole
 * "nothing changed" test. The only time-based reason left is the weekly fallback, which exists for the changes the
 * turn recorder cannot see (hand edits, edits outside any turn, shell work outside a repository).
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { readDomains } from './store.js'
import { registryMtime } from './changes.js'
import { mergePending, pendingDiff, readLedger, type PendingChange } from './ledger.js'
import { clock } from './time.js'

/** The dream's report file; its content is the report, its name is the only convention. */
export const DREAMS_FILE = 'dreams.md'

/** Even a completely quiet workspace is checked against reality this often. */
export const FALLBACK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000

/** One reason the dream should run. */
export type DreamSignal =
  | 'never'
  | 'changes'
  | 'registry'
  | 'fallback'

/** What a check found; `reasons` is model- and human-readable, ordered by weight. */
export interface DreamDue {
  due: boolean
  signals: DreamSignal[]
  reasons: string[]
  /** Advisory findings worth a human look, never a reason to wake: e.g. a covered path that is gone. */
  advisories: string[]
  /** The work list: knowledge files that changed since the ledger mark, oldest record first. */
  changes: PendingChange[]
  /** Epoch ms the last run began; undefined when this workspace was never consolidated. */
  lastRunAt?: number
  /** ms until the fallback would fire; undefined when there is no ledger to age. */
  nextFallbackIn?: number
}

async function mtime(file: string): Promise<number | undefined> {
  try {
    return (await fs.stat(file)).mtimeMs
  } catch {
    return undefined
  }
}

/**
 * Covered paths that no longer exist. Only ever an advisory: the file may be an unmounted share or a not-yet-checked
 * out directory, and a dream cannot make it reappear, so treating it as a trigger would arm a wake forever.
 */
async function deadPaths(ws: string): Promise<string[]> {
  const domains = await readDomains(ws)
  const dead: string[] = []
  for (const domain of domains) {
    for (const area of domain.paths) {
      if (await mtime(path.resolve(ws, area)) === undefined && !dead.includes(`${domain.name} → ${area}`)) {
        dead.push(`${domain.name} → ${area}`)
      }
    }
  }
  return dead
}

/**
 * Decide whether the dream has work.
 *
 * `includeFallback` separates the two callers: the write-triggered event path passes `false` (only recorded changes
 * may pre-empt the schedule), while a woken session or a human asking passes `true`, where the age of the last start
 * is itself a reason to go look for drift the turn recorder never saw.
 */
export async function dreamDue(
  ws: string,
  options: { includeFallback?: boolean, now?: number } = {},
): Promise<DreamDue> {
  const now = options.now ?? Date.now()
  const ledger = await readLedger(ws)
  const signals: DreamSignal[] = []
  const reasons: string[] = []
  const merged = await mergePending(ws, ledger)

  if (ledger === undefined) {
    signals.push('never')
    reasons.push('这个工作区还没整理过（还没有梦台账）')
  } else {
    if (merged.pending.length > 0) {
      signals.push('changes')
      const paths = merged.pending.slice(0, 3).map(change => change.path).join('、')
      const more = merged.pending.length > 3 ? ` 等 ${String(merged.pending.length)} 个` : ''
      reasons.push(`上次开始整理之后有知识文件变更：${paths}${more}`)
    }
    const registryAt = await registryMtime(ws)
    if (registryAt !== undefined && (ledger.registryAt === undefined || registryAt > ledger.registryAt)) {
      signals.push('registry')
      reasons.push('领域注册表变了（开/合/拆/改名/退役）')
    }
    if (options.includeFallback !== false) {
      const waited = now - ledger.runAt
      if (waited >= FALLBACK_INTERVAL_MS) {
        signals.push('fallback')
        reasons.push(`距上次整理 ${humanSpan(ledger.runAt, now)}，到了定期核对现状的兜底时间`)
      }
    }
  }

  const dead = await deadPaths(ws)
  return {
    due: signals.length > 0,
    signals,
    reasons,
    advisories: dead.length > 0
      ? [`这些被覆盖的路径当前不存在（不触发唤醒，核对时说明即可）：${dead.join('；')}`]
      : [],
    changes: merged.pending,
    ...(ledger === undefined ? {} : { lastRunAt: ledger.runAt }),
    ...(ledger === undefined
      ? {}
      : { nextFallbackIn: Math.max(0, FALLBACK_INTERVAL_MS - (now - ledger.runAt)) }),
  }
}

/** Render one span as a rounded human duration. */
export function humanSpan(fromMs: number, toMs: number): string {
  const minutes = Math.max(1, Math.round((toMs - fromMs) / 60_000))
  if (minutes < 60) return `${String(minutes)} 分钟`
  const hours = minutes / 60
  if (hours < 48) return `${hours.toFixed(1)} 小时`
  return `${(hours / 24).toFixed(1)} 天`
}

/** One-line answer for the model and for a human asking "why didn't it run". */
export function formatDreamDue(result: DreamDue): string {
  const lines = result.due
    ? [`该整理：${result.reasons.join('；')}`]
    : ['不用整理：上次整理之后，变更记录里没有新的知识文件改动，注册表也没变。']
  if (!result.due && result.nextFallbackIn !== undefined) {
    lines.push(`下一次兜底核对还有 ${humanSpan(0, result.nextFallbackIn)}。`)
  }
  if (result.advisories.length > 0) lines.push(...result.advisories)
  if (result.due) lines.push('按任务提示继续整理；最后一步仍然要覆盖写 dreams.md。')
  return lines.join('\n')
}

/**
 * The work list handed to a run: the changed knowledge files, each with the comparison excerpt the change record
 * kept for it. This is the "look at the modified content" step — it says which files moved and shows what moved in
 * them, so the run reads those files instead of walking the whole workspace.
 */
export async function formatWorkList(ws: string, changes: PendingChange[]): Promise<string> {
  if (changes.length === 0) return '（没有需要整理的知识文件变更）'
  const lines = [
    '本轮工作清单（来自 DSH workspace-changes 的记录；只读清单里的文件，不要遍历全库）：',
  ]
  let diffBudget = 24
  for (const [index, change] of changes.entries()) {
    if (index >= 12) {
      const rest = changes.slice(12).map(item => item.path).join('、')
      lines.push(`…另有 ${String(changes.length - 12)} 个文件：${rest}`)
      break
    }
    lines.push(`- ${change.path}（+${String(change.added)}/-${String(change.deleted)}，${clock(change.at)}）`)
    if (diffBudget <= 0) continue
    const diff = await pendingDiff(ws, change.seq)
    if (diff === undefined || diff.length === 0) continue
    const take = diff.slice(0, diffBudget)
    diffBudget -= take.length
    lines.push(...take.map(line => `    ${line}`))
    if (take.length < diff.length) lines.push('    …（摘录已截断，需要时读文件）')
  }
  return lines.join('\n')
}
