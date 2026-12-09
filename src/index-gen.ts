/** Generate the workspace index from the domain registry. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { displayPath, memoryDir, resolveInWorkspace } from './paths.js'
import { atomicWrite } from './store.js'
import { humanTime } from './time.js'
import type { DomainRecord } from './types.js'

const MAX_DOCS_PER_DOMAIN = 20
const MAX_DEPTH = 2

interface DocEntry {
  rel: string
  mtimeMs: number
}

async function listMarkdown(ws: string, root: string, depth = 0): Promise<DocEntry[]> {
  const abs = resolveInWorkspace(ws, root)
  if (!abs) return []
  try {
    const stat = await fs.stat(abs)
    if (stat.isFile()) {
      return abs.endsWith('.md') ? [{ rel: displayPath(ws, abs), mtimeMs: stat.mtimeMs }] : []
    }
  } catch {
    return []
  }
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(abs, { withFileTypes: true })
  } catch {
    return []
  }
  const docs: DocEntry[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const child = path.join(abs, entry.name)
    const rel = displayPath(ws, child)
    if (entry.isDirectory()) {
      if (depth < MAX_DEPTH) docs.push(...(await listMarkdown(ws, rel, depth + 1)))
    } else if (entry.name.endsWith('.md')) {
      try {
        docs.push({ rel, mtimeMs: (await fs.stat(child)).mtimeMs })
      } catch {
        // A file removed mid-scan is simply not indexed.
      }
    }
    if (docs.length >= MAX_DOCS_PER_DOMAIN) break
  }
  return docs
}

/** Rewrite `.dsh/memory/index.md`; returns the generated markdown and its document count. */
export async function rebuildIndex(
  ws: string,
  domains: DomainRecord[],
): Promise<{ markdown: string; docCount: number }> {
  const rows: string[] = []
  let docCount = 0
  for (const domain of domains) {
    const docs: DocEntry[] = []
    for (const root of domain.roots) docs.push(...(await listMarkdown(ws, root)))
    const unique = [...new Map(docs.map(doc => [doc.rel, doc])).values()]
    docCount += unique.length
    const latest = unique.reduce((max, doc) => Math.max(max, doc.mtimeMs), 0)
    rows.push(
      `| ${domain.id} | ${domain.owner} | ${domain.roots.map(root => `\`${root}\``).join('<br>')} | ${
        unique.length > 0
          ? unique.slice(0, MAX_DOCS_PER_DOMAIN).map(doc => `\`${doc.rel}\``).join('<br>')
          : '—'
      } | ${latest > 0 ? humanTime(new Date(latest)) : '—'} |`,
    )
  }
  const markdown = [
    '# Evergreen index',
    '',
    '> Generated from `.dsh/memory/domains.json` by dsh-evergreen — do not edit by hand.',
    '> Rebuild with the `evergreen_index` tool; register domains with `evergreen_register_domain`.',
    '',
    '| domain | owner | roots | docs | updated |',
    '|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n')
  await atomicWrite(path.join(memoryDir(ws), 'index.md'), markdown)
  return { markdown, docCount }
}
