/** Generate the workspace index from the domain registry. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { displayPath, memoryDir, resolveInWorkspace } from './paths.js'
import { atomicWrite } from './store.js'
import type { DomainRecord } from './types.js'

const MAX_DOCS_PER_DOMAIN = 20
const MAX_DEPTH = 2

async function listMarkdown(ws: string, root: string, depth = 0): Promise<string[]> {
  const abs = resolveInWorkspace(ws, root)
  if (!abs) return []
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(abs, { withFileTypes: true })
  } catch {
    return []
  }
  const docs: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const rel = displayPath(ws, path.join(abs, entry.name))
    if (entry.isDirectory()) {
      if (depth < MAX_DEPTH) docs.push(...(await listMarkdown(ws, rel, depth + 1)))
    } else if (entry.name.endsWith('.md')) {
      docs.push(rel)
    }
    if (docs.length >= MAX_DOCS_PER_DOMAIN) break
  }
  return docs
}

/** Rewrite `.dsh/memory/index.md`; returns the generated markdown. */
export async function rebuildIndex(ws: string, domains: DomainRecord[]): Promise<string> {
  const rows: string[] = []
  for (const domain of domains) {
    const docs: string[] = []
    for (const root of domain.roots) docs.push(...(await listMarkdown(ws, root)))
    rows.push(
      `| ${domain.id} | ${domain.owner} | ${domain.roots.map(r => `\`${r}\``).join('<br>')} | ${
        docs.length > 0 ? docs.slice(0, MAX_DOCS_PER_DOMAIN).map(d => `\`${d}\``).join('<br>') : '—'
      } |`,
    )
  }
  const md = [
    '# Evergreen index',
    '',
    '> Generated from `.dsh/memory/domains.json` — do not edit by hand.',
    '',
    '| domain | owner | roots | docs |',
    '|---|---|---|---|',
    ...rows,
    '',
  ].join('\n')
  await atomicWrite(path.join(memoryDir(ws), 'index.md'), md)
  return md
}
