/** Append-only domain history lines: what changed, when, by which tool. */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { memoryDir } from './paths.js'
import { humanTime } from './time.js'

async function appendLine(ws: string, domainId: string, line: string): Promise<void> {
  const dir = path.join(memoryDir(ws), 'history')
  const file = path.join(dir, `${domainId}.md`)
  await fs.mkdir(dir, { recursive: true })
  let header = ''
  try {
    await fs.stat(file)
  } catch {
    header = `# ${domainId} 变更记录\n\n> 只追加；由 dsh-evergreen 在领域内写入成功后记录。\n\n`
  }
  await fs.appendFile(file, `${header}${line}\n`, 'utf8')
}

/** Append one `- <time> · <path> · <tool>` line to the domain history file. */
export async function appendHistory(
  ws: string,
  domainId: string,
  rel: string,
  tool: string,
): Promise<void> {
  await appendLine(ws, domainId, `- ${humanTime()} · ${rel} · ${tool}`)
}

/** Append a free-form note (agent- or human-authored) to the domain history. */
export async function appendHistoryNote(
  ws: string,
  domainId: string,
  note: string,
): Promise<void> {
  await appendLine(ws, domainId, `- ${humanTime()} · ${note.replace(/\s+/g, ' ').trim()}`)
}
