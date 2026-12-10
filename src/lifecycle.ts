/** Domain lifecycle: open on demand, merge, rename, remove. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { rebuildIndex } from './index-gen.js'
import { displayPath, memoryDir } from './paths.js'
import { atomicWrite, domainForPath, readDomains, writeDomains } from './store.js'
import { humanTime, stamp } from './time.js'
import type { DomainRecord } from './types.js'

/** Derive a readable id from the first uncovered path. */
export function deriveDomainId(area: string): string {
  const base = path.basename(area).replace(/\.md$/i, '')
  const slug = base
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48)
  return slug || 'area'
}

function uniqueId(domains: DomainRecord[], base: string): string {
  let id = base
  let suffix = 2
  while (domains.some(domain => domain.id === id)) {
    id = `${base}-${suffix}`
    suffix += 1
  }
  return id
}

export interface OpenResult {
  ids: string[]
  created: boolean
  domain?: DomainRecord
  docCount: number
}

/**
 * Open an area for the paths that no domain covers yet.
 *
 * - Every path already covered by some domain: reuse those domains, create nothing.
 * - Some paths uncovered: open one domain for exactly the uncovered paths.
 * - `id` supplied: upsert that domain (explicit intent to extend it).
 */
export async function openDomain(ws: string, paths: string[], id?: string): Promise<OpenResult> {
  const domains = await readDomains(ws)

  if (id) {
    const existing = domains.find(domain => domain.id === id)
    const record: DomainRecord = {
      id,
      paths: [...new Set([...(existing?.paths ?? []), ...paths])],
    }
    const next = existing
      ? domains.map(domain => domain.id === id ? record : domain)
      : [...domains, record]
    await writeDomains(ws, next)
    const index = await rebuildIndex(ws, next)
    return { ids: [id], created: existing === undefined, domain: record, docCount: index.docCount }
  }

  const coveredBy = new Set<string>()
  const uncovered: string[] = []
  for (const area of paths) {
    const domain = domainForPath(domains, ws, area)
    if (domain) coveredBy.add(domain.id)
    else uncovered.push(area)
  }
  if (uncovered.length === 0) {
    const index = await rebuildIndex(ws, domains)
    return { ids: [...coveredBy], created: false, docCount: index.docCount }
  }

  const record: DomainRecord = { id: uniqueId(domains, deriveDomainId(uncovered[0]!)), paths: uncovered }
  const next = [...domains, record]
  await writeDomains(ws, next)
  const index = await rebuildIndex(ws, next)
  return { ids: [record.id], created: true, domain: record, docCount: index.docCount }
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

async function appendMergedHistory(ws: string, intoId: string, fromIds: string[]): Promise<string[]> {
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
  record?: DomainRecord
  merged?: string[]
  docCount?: number
  archivedHistory?: string[]
}

/** Fold one or more domains into `intoId`: union paths, merge history, rebuild index. */
export async function mergeDomains(ws: string, intoId: string, fromIds: string[]): Promise<MergeResult> {
  const domains = await readDomains(ws)
  const into = domains.find(domain => domain.id === intoId)
  if (!into) return { ok: false, error: `没有目标领域 ${intoId}` }
  const sources = [...new Set(fromIds)].filter(id => id !== intoId)
  if (sources.length === 0) return { ok: false, error: '至少要给一个待合并领域（不能只给 into）' }
  const missing = sources.filter(id => !domains.some(domain => domain.id === id))
  if (missing.length > 0) return { ok: false, error: `没有领域 ${missing.join(', ')}` }
  const sourceRecords = sources.map(id => domains.find(domain => domain.id === id)!)

  const record: DomainRecord = {
    id: intoId,
    paths: [...new Set([...into.paths, ...sourceRecords.flatMap(domain => domain.paths)])],
  }
  const archivedHistory = await appendMergedHistory(ws, intoId, sources)
  const next = domains
    .filter(domain => !sources.includes(domain.id))
    .map(domain => domain.id === intoId ? record : domain)
  await writeDomains(ws, next)
  const index = await rebuildIndex(ws, next)
  return {
    ok: true,
    record,
    merged: sources,
    docCount: index.docCount,
    archivedHistory,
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
  const renamed: DomainRecord = { id: toId, paths: record.paths }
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
