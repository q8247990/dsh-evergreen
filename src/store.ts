/** Durable domain registry and atomic file writes. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isWithin, memoryDir } from './paths.js'
import type { DomainRecord } from './types.js'

const DOMAINS_FILE = 'domains.json'

function cleanPath(value: string): string {
  return value.replace(/^\.\/+/, '').replace(/\/+$/, '')
}

/** Read one record, accepting the pre-0.2 shape (`id` / `roots` / `writeScopes`). */
function normalizeDomain(raw: unknown): DomainRecord | undefined {
  const record = raw as Record<string, unknown>
  const name = typeof record?.name === 'string' && record.name.trim().length > 0
    ? record.name.trim()
    : typeof record?.id === 'string' && record.id.trim().length > 0
      ? record.id.trim()
      : undefined
  if (!name) return undefined
  const collected = [
    ...(Array.isArray(record.paths) ? record.paths : []),
    ...(Array.isArray(record.roots) ? record.roots : []),
    ...(Array.isArray(record.writeScopes) ? record.writeScopes : []),
  ].filter((value): value is string => typeof value === 'string' && value.length > 0)
  const paths = [...new Set(collected.map(cleanPath).filter(Boolean))]
  return paths.length > 0 ? { name, paths } : undefined
}

export async function readDomains(ws: string): Promise<DomainRecord[]> {
  const file = path.join(memoryDir(ws), DOMAINS_FILE)
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.map(normalizeDomain).filter((domain): domain is DomainRecord => domain !== undefined)
  } catch {
    return []
  }
}

export async function writeDomains(ws: string, domains: DomainRecord[]): Promise<void> {
  await atomicWrite(
    path.join(memoryDir(ws), DOMAINS_FILE),
    `${JSON.stringify(domains, null, 2)}\n`,
  )
}

/**
 * The most specific domain covering `abs` (longest matching path). Overlaps are
 * legal — the dream merges them — so attribution has to be deterministic.
 */
export function domainForPath(domains: DomainRecord[], ws: string, abs: string): DomainRecord | undefined {
  let best: DomainRecord | undefined
  let bestLength = -1
  for (const domain of domains) {
    for (const area of domain.paths) {
      if (!isWithin(ws, abs, area)) continue
      const length = path.resolve(ws, area).length
      if (length > bestLength) {
        best = domain
        bestLength = length
      }
    }
  }
  return best
}

/** Replace a file without exposing partial content; same-directory rename is atomic. */
export async function atomicWrite(file: string, data: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    const handle = await fs.open(tmp, 'w')
    try {
      await handle.writeFile(data, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(tmp, file)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}
