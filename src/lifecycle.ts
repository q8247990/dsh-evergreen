/** Domain lifecycle: open on demand, merge, rename, remove — keyed by name. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { rebuildIndex } from './index-gen.js'
import { historyLabel } from './label.js'
import { nearbyDomains, type Nearby } from './nearby.js'
import { displayPath, memoryDir } from './paths.js'
import { atomicWrite, domainForPath, readDomains, writeDomains } from './store.js'
import { humanTime, stamp } from './time.js'
import type { DomainRecord } from './types.js'

export interface OpenResult {
  names: string[]
  created: boolean
  domain?: DomainRecord
  docCount: number
  /** Areas that look close to the uncovered paths, for the model to consider. */
  nearby: Nearby[]
  /** When no area was created because coverage already existed. */
  coveredBy?: string[]
}

function mergeNearby(lists: Nearby[][]): Nearby[] {
  const best = new Map<string, Nearby>()
  for (const list of lists) {
    for (const item of list) {
      const current = best.get(item.domain.name)
      if (!current || item.score > current.score) best.set(item.domain.name, item)
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, 3)
}

/**
 * Open an area by name.
 *
 * - The name already exists: union the paths into it (explicit intent).
 * - Every path is already covered: reuse those areas, create nothing.
 * - Otherwise: create the area with the given paths, and report nearby areas.
 */
export async function openDomain(ws: string, name: string, paths: string[]): Promise<OpenResult> {
  const domains = await readDomains(ws)

  const existing = domains.find(domain => domain.name === name)
  if (existing) {
    const record: DomainRecord = { name, paths: [...new Set([...existing.paths, ...paths])] }
    const next = domains.map(domain => domain.name === name ? record : domain)
    await writeDomains(ws, next)
    const index = await rebuildIndex(ws, next)
    return { names: [name], created: false, domain: record, docCount: index.docCount, nearby: [] }
  }

  const coveredBy = new Set<string>()
  const uncovered: string[] = []
  for (const area of paths) {
    const domain = domainForPath(domains, ws, area)
    if (domain) coveredBy.add(domain.name)
    else uncovered.push(area)
  }
  if (uncovered.length === 0) {
    const index = await rebuildIndex(ws, domains)
    return {
      names: [...coveredBy],
      created: false,
      docCount: index.docCount,
      nearby: [],
      coveredBy: [...coveredBy],
    }
  }

  const nearby = mergeNearby(uncovered.map(area => nearbyDomains(domains, area)))
  const record: DomainRecord = { name, paths }
  const next = [...domains, record]
  await writeDomains(ws, next)
  const index = await rebuildIndex(ws, next)
  return { names: [name], created: true, domain: record, docCount: index.docCount, nearby }
}

function historyFile(ws: string, name: string): string {
  return path.join(memoryDir(ws), 'history', `${historyLabel(name)}.md`)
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
async function archiveHistory(ws: string, name: string, suffix: string): Promise<string> {
  const source = historyFile(ws, name)
  const content = await readMaybe(source)
  const target = path.join(archiveDir(ws), `${historyLabel(name)}-${suffix}-${stamp()}.md`)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await atomicWrite(target, content ?? `# ${name}\n\n> 空历史，随 ${suffix} 归档。\n`)
  if (content !== undefined) await fs.unlink(source)
  return target
}

async function appendMergedHistory(ws: string, into: string, from: string[]): Promise<string[]> {
  const target = historyFile(ws, into)
  const existing = await readMaybe(target)
  const header = existing ?? `# ${into} 变更记录\n\n> 只追加；由 dsh-evergreen 在领域内写入成功后记录。\n\n`
  const merged: string[] = []
  for (const name of from) {
    const content = await readMaybe(historyFile(ws, name))
    if (content !== undefined) {
      const body = historyBody(content)
      merged.push(`## 合并自 ${name} · ${humanTime()}\n${body.length > 0 ? `\n${body}\n` : ''}`)
    }
  }
  const next = merged.length > 0 ? `${header.trimEnd()}\n\n${merged.join('\n')}\n` : header
  await atomicWrite(target, next)
  const archived: string[] = []
  for (const name of from) {
    archived.push(await archiveHistory(ws, name, 'merged'))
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

/** Fold one or more areas into `into`: union paths, merge history, rebuild index. */
export async function mergeDomains(ws: string, into: string, from: string[]): Promise<MergeResult> {
  const domains = await readDomains(ws)
  const target = domains.find(domain => domain.name === into)
  if (!target) return { ok: false, error: `没有领域「${into}」` }
  const sources = [...new Set(from)].filter(name => name !== into)
  if (sources.length === 0) return { ok: false, error: '至少要给一个待合并领域（不能只给 into）' }
  const missing = sources.filter(name => !domains.some(domain => domain.name === name))
  if (missing.length > 0) return { ok: false, error: `没有领域 ${missing.map(name => `「${name}」`).join('、')}` }
  const sourceRecords = sources.map(name => domains.find(domain => domain.name === name)!)

  const record: DomainRecord = {
    name: into,
    paths: [...new Set([...target.paths, ...sourceRecords.flatMap(domain => domain.paths)])],
  }
  const archivedHistory = await appendMergedHistory(ws, into, sources)
  const next = domains
    .filter(domain => !sources.includes(domain.name))
    .map(domain => domain.name === into ? record : domain)
  await writeDomains(ws, next)
  const index = await rebuildIndex(ws, next)
  return { ok: true, record, merged: sources, docCount: index.docCount, archivedHistory }
}

export interface RenameResult {
  ok: boolean
  error?: string
  record?: DomainRecord
  archivedHistory?: string
  docCount?: number
}

/** Rename one area; the history file follows the name. */
export async function renameDomain(ws: string, from: string, to: string): Promise<RenameResult> {
  const domains = await readDomains(ws)
  const record = domains.find(domain => domain.name === from)
  if (!record) return { ok: false, error: `没有领域「${from}」` }
  if (domains.some(domain => domain.name === to)) return { ok: false, error: `领域「${to}」已存在` }
  const renamed: DomainRecord = { name: to, paths: record.paths }
  const next = domains.map(domain => domain.name === from ? renamed : domain)
  const source = historyFile(ws, from)
  const content = await readMaybe(source)
  let archivedHistory: string | undefined
  if (content !== undefined && historyLabel(from) !== historyLabel(to)) {
    const body = historyBody(content)
    await atomicWrite(historyFile(ws, to), `# ${to} 变更记录\n\n> 只追加；由 dsh-evergreen 在领域内写入成功后记录。\n\n${
      body.length > 0 ? `${body}\n` : ''
    }`)
    archivedHistory = await archiveHistory(ws, from, `renamed-to-${historyLabel(to)}`)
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

/** Retire one area from the registry; its documents stay where they are. */
export async function removeDomain(ws: string, name: string): Promise<RemoveResult> {
  const domains = await readDomains(ws)
  const record = domains.find(domain => domain.name === name)
  if (!record) return { ok: false, error: `没有领域「${name}」` }
  const next = domains.filter(domain => domain.name !== name)
  const archivedHistory = await archiveHistory(ws, name, 'removed')
  await writeDomains(ws, next)
  const index = await rebuildIndex(ws, next)
  return { ok: true, record, archivedHistory, docCount: index.docCount }
}

/** Workspace-relative display of an archive path, for tool output. */
export function archiveDisplay(ws: string, file: string): string {
  return displayPath(ws, file)
}
