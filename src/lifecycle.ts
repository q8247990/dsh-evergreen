/** Domain lifecycle: open on demand, merge, rename, remove — keyed by name. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { appendHistoryNote, historyHeader } from './history.js'
import { rebuildIndex, type OverlayResult } from './index-gen.js'
import { historyLabel } from './label.js'
import { nearbyDomains, type Nearby } from './nearby.js'
import { displayPath, isInside, isWithin, memoryDir } from './paths.js'
import { atomicWrite, domainForPath, readDomains, writeDomains } from './store.js'
import { humanTime, stamp } from './time.js'
import type { DomainRecord } from './types.js'

export interface OpenResult {
  created: boolean
  domain?: DomainRecord
  docCount: number
  /** Areas that look close to the uncovered paths, for the model to consider. */
  nearby: Nearby[]
  /** When no area was created because coverage already existed. */
  coveredBy?: string[]
  /** Result of syncing the generated AGENTS.local.md overlay. */
  overlay?: OverlayResult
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
    if (record.paths.length === existing.paths.length) {
      const index = await rebuildIndex(ws, domains)
      return { created: false, domain: existing, docCount: index.docCount, nearby: [], overlay: index.overlay }
    }
    const next = domains.map(domain => domain.name === name ? record : domain)
    await writeDomains(ws, next)
    const index = await rebuildIndex(ws, next)
    return { created: false, domain: record, docCount: index.docCount, nearby: [], overlay: index.overlay }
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
      created: false,
      docCount: index.docCount,
      nearby: [],
      coveredBy: [...coveredBy],
      overlay: index.overlay,
    }
  }

  const nearby = mergeNearby(uncovered.map(area => nearbyDomains(domains, area)))
  const record: DomainRecord = { name, paths }
  const next = [...domains, record]
  await writeDomains(ws, next)
  const index = await rebuildIndex(ws, next)
  return { created: true, domain: record, docCount: index.docCount, nearby, overlay: index.overlay }
}

function historyFile(ws: string, name: string): string {
  return path.join(memoryDir(ws), 'history', `${historyLabel(name)}.md`)
}

function archiveDir(ws: string): string {
  return path.join(memoryDir(ws), 'history', 'archive')
}

/** Drop the generated header so merged history bodies concatenate cleanly. */
function historyBody(text: string): string {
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
  const header = existing ?? historyHeader(into)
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
  overlay?: OverlayResult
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
  return { ok: true, record, merged: sources, docCount: index.docCount, archivedHistory, overlay: index.overlay }
}

export interface RenameResult {
  ok: boolean
  error?: string
  record?: DomainRecord
  archivedHistory?: string
  docCount?: number
  overlay?: OverlayResult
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
  if (content !== undefined) {
    const body = historyBody(content)
    await atomicWrite(historyFile(ws, to), `${historyHeader(to)}${body.length > 0 ? `${body}\n` : ''}`)
    if (historyLabel(from) !== historyLabel(to)) {
      archivedHistory = await archiveHistory(ws, from, `renamed-to-${historyLabel(to)}`)
    }
  }
  await writeDomains(ws, next)
  const index = await rebuildIndex(ws, next)
  return { ok: true, record: renamed, archivedHistory, docCount: index.docCount, overlay: index.overlay }
}

export interface RemoveResult {
  ok: boolean
  error?: string
  record?: DomainRecord
  archivedHistory?: string
  docCount?: number
  overlay?: OverlayResult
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
  return { ok: true, record, archivedHistory, docCount: index.docCount, overlay: index.overlay }
}

export interface SplitPart {
  name: string
  paths: string[]
}

export interface SplitResult {
  ok: boolean
  error?: string
  record?: DomainRecord
  parts?: DomainRecord[]
  archivedHistory?: string
  docCount?: number
  overlay?: OverlayResult
}

function cleanPartName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const name = value.trim()
  if (name.length === 0 || name.length > 80) return undefined
  if (/[\u0000-\u001f]/.test(name)) return undefined
  return name
}

function normalizeSplitPath(ws: string, value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  const abs = path.resolve(ws, value.trim())
  if (!isInside(ws, abs) || abs === path.resolve(ws)) return undefined
  return displayPath(ws, abs)
}

const MAX_SPLIT_FILES = 5000

interface FileScan {
  files: string[]
  incomplete: boolean
}

/** All regular files below a directory, skipping only node_modules and .git. */
async function listFiles(abs: string, depth = 0, scan: FileScan = { files: [], incomplete: false }): Promise<FileScan> {
  if (depth > 5 || scan.files.length >= MAX_SPLIT_FILES) {
    scan.incomplete = true
    return scan
  }
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(abs, { withFileTypes: true })
  } catch {
    scan.incomplete = true
    return scan
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const child = path.join(abs, entry.name)
    if (entry.isDirectory()) await listFiles(child, depth + 1, scan)
    else if (entry.isFile()) scan.files.push(child)
  }
  return scan
}

/**
 * Split one area into several. Every old path must be assigned to exactly one
 * part; a part may also add new sibling files so a document can be split into
 * new documents in the same directory. Documents themselves are not moved or
 * rewritten — the caller writes the new docs first, then splits the registry.
 */
export async function splitDomain(
  ws: string,
  name: string,
  parts: SplitPart[],
): Promise<SplitResult> {
  const domains = await readDomains(ws)
  const record = domains.find(domain => domain.name === name)
  if (!record) return { ok: false, error: `没有领域「${name}」` }
  if (!Array.isArray(parts) || parts.length < 2) {
    return { ok: false, error: '拆分至少需要两个部分' }
  }

  const partRecords: DomainRecord[] = []
  const names = new Set<string>()
  const assignedAll = new Map<string, string>()

  for (const [index, raw] of parts.entries()) {
    const partName = cleanPartName(raw?.name)
    if (!partName) return { ok: false, error: `第 ${index + 1} 个部分的名字无效` }
    if (names.has(partName)) return { ok: false, error: `部分名字重复：「${partName}」` }
    names.add(partName)
    if (partName !== name && domains.some(domain => domain.name === partName)) {
      return { ok: false, error: `领域「${partName}」已存在` }
    }
    if (!Array.isArray(raw?.paths) || raw.paths.length === 0) {
      return { ok: false, error: `部分「${partName}」没有路径` }
    }
    const paths: string[] = []
    for (const input of raw.paths) {
      const rel = normalizeSplitPath(ws, input)
      if (!rel) return { ok: false, error: `部分「${partName}」的路径无效：${String(input)}` }
      if (paths.includes(rel)) continue
      const owner = assignedAll.get(rel)
      if (owner) return { ok: false, error: `路径 ${rel} 同时分给了「${owner}」和「${partName}」` }
      assignedAll.set(rel, partName)
      paths.push(rel)
    }
    partRecords.push({ name: partName, paths })
  }

  const oldPaths = record.paths
  const oldSet = new Set(oldPaths)
  const oldFileDirs = new Set<string>()
  for (const old of oldPaths) {
    const absOld = path.resolve(ws, old)
    let isDir = false
    try {
      isDir = (await fs.stat(absOld)).isDirectory()
    } catch {
      // A path that does not exist yet is treated as a file (sibling-friendly).
    }
    if (!isDir) oldFileDirs.add(path.dirname(absOld))
  }

  const assignedOld = new Map<string, number>()
  for (const part of partRecords) {
    for (const rel of part.paths) {
      if (oldSet.has(rel)) {
        assignedOld.set(rel, (assignedOld.get(rel) ?? 0) + 1)
        continue
      }
      const abs = path.resolve(ws, rel)
      const nearOld = oldPaths.some(old => isWithin(ws, abs, old)) || oldFileDirs.has(path.dirname(abs))
      if (!nearOld) {
        return {
          ok: false,
          error: `新路径 ${rel} 不在旧领域「${name}」的覆盖范围或同目录内`,
        }
      }
    }
  }
  for (const old of oldPaths) {
    const count = assignedOld.get(old) ?? 0
    if (count > 1) return { ok: false, error: `旧路径 ${old} 被分到了多个部分` }
    if (count === 1) continue
    const absOld = path.resolve(ws, old)
    let isDir = false
    try {
      isDir = (await fs.stat(absOld)).isDirectory()
    } catch {
      // A missing path cannot be replaced by descendants.
    }
    if (!isDir) return { ok: false, error: `旧路径 ${old} 没有分到任何部分` }
    const scan = await listFiles(absOld)
    if (scan.incomplete) {
      return { ok: false, error: `目录 ${old} 过深、过大或不可读，先拆成子目录再拆领域` }
    }
    const missing = scan.files.find(file =>
      !partRecords.some(part => part.paths.some(rel => isWithin(ws, file, rel))))
    if (missing) {
      return {
        ok: false,
        error: `旧路径 ${old} 没有分到任何部分：${displayPath(ws, missing)} 未被任何部分覆盖`,
      }
    }
  }

  const oldHistory = await readMaybe(historyFile(ws, name))
  const archivedHistory = oldHistory !== undefined
    ? await archiveHistory(ws, name, 'split')
    : undefined

  const next: DomainRecord[] = []
  for (const domain of domains) {
    if (domain.name === name) next.push(...partRecords)
    else next.push(domain)
  }
  await writeDomains(ws, next)
  for (const part of partRecords) {
    try {
      await appendHistoryNote(ws, part.name, `从「${name}」拆出：${part.paths.join('、')}`)
    } catch {
      // History is best-effort; a failed note never undoes the split.
    }
  }
  const index = await rebuildIndex(ws, next)
  return { ok: true, record, parts: partRecords, archivedHistory, docCount: index.docCount, overlay: index.overlay }
}
