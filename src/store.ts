/** Durable domain registry and atomic file writes. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isWithin, memoryDir } from './paths.js'
import type { DomainRecord } from './types.js'

const DOMAINS_FILE = 'domains.json'

export async function readDomains(ws: string): Promise<DomainRecord[]> {
  const file = path.join(memoryDir(ws), DOMAINS_FILE)
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
    return Array.isArray(parsed) ? (parsed as DomainRecord[]) : []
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

/** The first domain whose write scope covers `abs`, if any. */
export function domainForPath(domains: DomainRecord[], ws: string, abs: string): DomainRecord | undefined {
  return domains.find(domain => domain.writeScopes.some(scope => isWithin(ws, abs, scope)))
}

/** Replace a file without exposing partial content; same-directory rename is atomic. */
export async function atomicWrite(file: string, data: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  const handle = await fs.open(tmp, 'w')
  try {
    await handle.writeFile(data, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(tmp, file)
}
