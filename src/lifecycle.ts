/** Domain lifecycle: create/update, merge, rename, remove — registry-level operations. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { rebuildIndex } from './index-gen.js'
import { displayPath, isWithin, memoryDir } from './paths.js'
import { readDomains, writeDomains } from './store.js'
import { atomicWrite } from './store.js'
import { humanTime, stamp } from './time.js'
import type { DomainRecord } from './types.js'

/** One write-scope overlap between a candidate domain and an existing one. */
export interface ScopeConflict {
  domain: string
  other: string
  scope: string
  otherScope: string
}

/** Write scopes must stay disjoint: routing a write to one owner cannot be ambiguous. */
export function scopeConflicts(
  domains: DomainRecord[],
  record: DomainRecord,
  ws: string,
): ScopeConflict[] {
  const conflicts: ScopeConflict[] = []
  for (const other of domains) {
    if (other.id === record.id) continue
    for (const scope of record.writeScopes) {
      for (const otherScope of other.writeScopes) {
        if (isWithin(ws, scope, otherScope) || isWithin(ws, otherScope, scope)) {
          conflicts.push({ domain: record.id, other: other.id, scope, otherScope })
        }
      }
    }
  }
  return conflicts
}

/** All conflicts among the current registry (used to surface legacy overlaps). */
export function registryConflicts(domains: DomainRecord[], ws: string): ScopeConflict[] {
  const seen = new Set<string>()
  const conflicts: ScopeConflict[] = []
  for (const record of domains) {
    for (const conflict of scopeConflicts(domains, record, ws)) {
      const key = [conflict.domain, conflict.other, conflict.scope, conflict.otherScope].sort().join('|')
      if (seen.has(key)) continue
      seen.add(key)
      conflicts.push(conflict)
    }
  }
  return conflicts
}

export function formatConflicts(conflicts: ScopeConflict[]): string {
  return conflicts
    .map(conflict => `写权 ${conflict.scope}（${conflict.domain}）与 ${conflict.otherScope}（${conflict.other}）重叠`)
    .join('；')
}

export interface UpsertResult {
  created: boolean
  docCount: number
  domains: DomainRecord[]
  conflicts: ScopeConflict[]
}

/** Create or replace one domain; refuses write-scope overlaps with other domains. */
export async function upsertDomain(ws: string, record: DomainRecord): Promise<UpsertResult> {
  const domains = await readDomains(ws)
  const conflicts = scopeConflicts(domains, record, ws)
  if (conflicts.length > 0) {
    return { created: false, docCount: 0, domains, conflicts }
  }
  const existing = domains.findIndex(domain => domain.id === record.id)
  const created = existing < 0
  if (created) domains.push(record)
  else domains[existing] = record
  await writeDomains(ws, domains)
  const index = await rebuildIndex(ws, domains)
  return { created, docCount: index.docCount, domains, conflicts: [] }
}

function historyFile(ws: string, id: string): string {
  return path.join(memoryDir(ws), 'history', `${id}.md`)
}

function archiveDir(ws: string): string {
  return path.join(memoryDir(ws), 'history', 'archive')
}

/** Drop the generated header so merged history bodies concatenate cleanly. */
export function historyBody(text: string): string {
  const lines = text.split('\n')
  let start = 0
  while (start < lines.length) {
    const line = lines[start]!
    if (line.startsWith('# ') || line.startsWith('>') || line.trim() === '') start += 1
    else break
  }
  return lines.slice(start).join('\n').trim()
}

async function readMaybe(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8')
  } catch {
    return undefined
  }
}

/** Move one history file into `history/archive/` under a deterministic name. */
async function archiveHistory(ws: string, id: string, suffix: string): Promise<string> {
  const source = historyFile(ws, id)
  const content = await readMaybe(source)
  const target = path.join(archiveDir(ws), `${id}-${suffix}-${stamp()}.md`)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await atomicWrite(target, content ?? `# ${id}\n\n> 空历史，随 ${suffix} 归档。\n`)
  if (content !== undefined) await fs.unlink(source)
  return target
}

async function appendMergedHistory(
  ws: string,
  intoId: string,
  fromIds: string[],
): Promise<string[]> {
  const target = historyFile(ws, intoId)
  const existing = await readMaybe(target)
  const header = existing ?? `# ${intoId} 变更记录\n\n> 只追加；由 dsh-evergreen 在领域内写入成功后记录。\n\n`
  const merged: string[] = []
  for (const id of fromIds) {
    const content = await readMaybe(historyFile(ws, id))
    if (content !== undefined) {
      const body = historyBody(content)
      merged.push(`## 合并自 ${id} · ${humanTime()}\n${body.length > 0 ? `\n${body}\n` : ''}`)
    }
  }
  const next = merged.length > 0 ? `${header.trimEnd()}\n\n${merged.join('\n')}\n` : header
  await atomicWrite(target, next)
  const archived: string[] = []
  for (const id of fromIds) {
    archived.push(await archiveHistory(ws, id, 'merged'))
  }
  return archived
}

export interface MergeResult {
  ok: boolean
  error?: string
  conflict?: ScopeConflict[]
  record?: DomainRecord
  merged?: string[]
  docCount?: number
  archivedHistory?: string[]
  ownerNote?: string
}

/** Fold one or more domains into `intoId`: union roots/scopes, merge history, rebuild index. */
export async function mergeDomains(ws: string, intoId: string, fromIds: string[]): Promise<MergeResult> {
  const domains = await readDomains(ws)
  const into = domains.find(domain => domain.id === intoId)
  if (!into) return { ok: false, error: `没有目标领域 ${intoId}` }
  const sources = [...new Set(fromIds)].filter(id => id !== intoId)
  if (sources.length === 0) return { ok: false, error: '至少要给一个待合并领域（不能只给 into）' }
  const missing = sources.filter(id => !domains.some(domain => domain.id === id))
  if (missing.length > 0) return { ok: false, error: `没有领域 ${missing.join(', ')}` }
  const sourceRecords = sources.map(id => domains.find(domain => domain.id === id)!)
  const otherOwners = sourceRecords.filter(domain => domain.owner !== into.owner).map(domain => domain.id)

  const exceptions = [...new Set([
    ...(into.exceptions ?? []),
    ...sourceRecords.flatMap(domain => domain.exceptions ?? []),
  ])]
  const record: DomainRecord = {
    ...into,
    roots: [...new Set([...into.roots, ...sourceRecords.flatMap(domain => domain.roots)])],
    writeScopes: [...new Set([...into.writeScopes, ...sourceRecords.flatMap(domain => domain.writeScopes)])],
    ...(exceptions.length > 0 ? { exceptions } : {}),
  }

  const remaining = domains.filter(domain => !sources.includes(domain.id) && domain.id !== intoId)
  const conflicts = scopeConflicts(remaining, record, ws)
  if (conflicts.length > 0) return { ok: false, conflict: conflicts, error: formatConflicts(conflicts) }

  const archivedHistory = await appendMergedHistory(ws, intoId, sources)
  const next = domains.filter(domain => !sources.includes(domain.id)).map(domain => domain.id === intoId ? record : domain)
  await writeDomains(ws, next)
  const index = await rebuildIndex(ws, next)
  return {
    ok: true,
    record,
    merged: sources,
    docCount: index.docCount,
    archivedHistory,
    ...(otherOwners.length > 0
      ? { ownerNote: `注意：${otherOwners.join('、')} 的 owner 与 ${intoId} 不同，已保留 ${intoId} 的 owner ${into.owner}。` }
      : {}),
  }
}

export interface RenameResult {
  ok: boolean
  error?: string
  record?: DomainRecord
  archivedHistory?: string
  docCount?: number
}

/** Rename one domain id; the history file follows the id. */
export async function renameDomain(ws: string, fromId: string, toId: string): Promise<RenameResult> {
  const domains = await readDomains(ws)
  const record = domains.find(domain => domain.id === fromId)
  if (!record) return { ok: false, error: `没有领域 ${fromId}` }
  if (domains.some(domain => domain.id === toId)) return { ok: false, error: `领域 ${toId} 已存在` }
  const renamed: DomainRecord = { ...record, id: toId }
  const next = domains.map(domain => domain.id === fromId ? renamed : domain)
  const source = historyFile(ws, fromId)
  const content = await readMaybe(source)
  let archivedHistory: string | undefined
  if (content !== undefined) {
    const target = historyFile(ws, toId)
    const body = historyBody(content)
    await atomicWrite(target, `# ${toId} 变更记录\n\n> 只追加；由 dsh-evergreen 在领域内写入成功后记录。\n\n${
      body.length > 0 ? `${body}\n` : ''
    }`)
    archivedHistory = await archiveHistory(ws, fromId, `renamed-to-${toId}`)
  }
  await writeDomains(ws, next)
  const index = await rebuildIndex(ws, next)
  return { ok: true, record: renamed, archivedHistory, docCount: index.docCount }
}

export interface RemoveResult {
  ok: boolean
  error?: string
  record?: DomainRecord
  archivedHistory?: string
  docCount?: number
}

/** Retire one domain from the registry; its documents stay where they are. */
export async function removeDomain(ws: string, id: string): Promise<RemoveResult> {
  const domains = await readDomains(ws)
  const record = domains.find(domain => domain.id === id)
  if (!record) return { ok: false, error: `没有领域 ${id}` }
  const next = domains.filter(domain => domain.id !== id)
  const archivedHistory = await archiveHistory(ws, id, 'removed')
  await writeDomains(ws, next)
  const index = await rebuildIndex(ws, next)
  return { ok: true, record, archivedHistory, docCount: index.docCount }
}

/** Workspace-relative display of an archive path, for tool output. */
export function archiveDisplay(ws: string, file: string): string {
  return displayPath(ws, file)
}
