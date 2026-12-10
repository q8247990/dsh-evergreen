/** Append-only domain history lines: what changed, when, by which tool. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { historyLabel } from './label.js'
import { memoryDir } from './paths.js'
import { humanTime } from './time.js'

/** Shared header for a domain's append-only history file. */
export function historyHeader(name: string): string {
  return `# ${name} 变更记录\n\n> 只追加；由 dsh-evergreen 在领域内写入成功后记录。\n\n`
}

async function appendLine(ws: string, domain: string, line: string): Promise<void> {
  const dir = path.join(memoryDir(ws), 'history')
  const file = path.join(dir, `${historyLabel(domain)}.md`)
  await fs.mkdir(dir, { recursive: true })
  let header = ''
  try {
    await fs.stat(file)
  } catch {
    header = historyHeader(domain)
  }
  await fs.appendFile(file, `${header}${line}\n`, 'utf8')
}

/** Append one `- <time> · <path> · <tool>` line to the domain history file. */
export async function appendHistory(
  ws: string,
  domain: string,
  rel: string,
  tool: string,
): Promise<void> {
  await appendLine(ws, domain, `- ${humanTime()} · ${rel} · ${tool}`)
}

/** Append a free-form note (agent- or human-authored) to the domain history. */
export async function appendHistoryNote(
  ws: string,
  domain: string,
  note: string,
): Promise<void> {
  await appendLine(ws, domain, `- ${humanTime()} · ${note.replace(/\s+/g, ' ').trim()}`)
}
