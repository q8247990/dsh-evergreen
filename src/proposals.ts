/** Writes to paths no domain covers become proposal files instead of failing or asking for approval. */

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isInstructions } from './gate.js'
import { displayPath, isInside, memoryDir } from './paths.js'
import { atomicWrite } from './store.js'
import { humanTime, stamp } from './time.js'
import type { ProposalRecord } from './types.js'

/** Directory holding one JSON record and one Markdown view per proposal. */
export function proposalsDir(ws: string): string {
  return path.join(memoryDir(ws), 'proposals')
}

function fenceFor(text: string): string {
  return text.includes('```') ? '````' : '```'
}

function renderMarkdown(record: ProposalRecord): string {
  const lines = [
    `# 写入提案 ${record.id}`,
    '',
    `- 状态：${record.status}`,
    `- 目标：\`${record.target}\``,
    `- 工具：${record.tool}`,
    `- 创建：${humanTime(new Date(record.createdAt))}`,
  ]
  if (record.appliedAt) lines.push(`- 应用：${humanTime(new Date(record.appliedAt))}`)
  lines.push(`- 原因：${record.reason}`, '')

  const args = record.args
  if (record.tool === 'write' && typeof args.content === 'string') {
    const fence = fenceFor(args.content)
    lines.push('## 拟写入内容', '', `${fence}markdown`, args.content, fence, '')
  } else if (record.tool === 'edit') {
    const oldText = typeof args.old_string === 'string' ? args.old_string : ''
    const newText = typeof args.new_string === 'string' ? args.new_string : ''
    const fence = fenceFor(`${oldText}\n${newText}`)
    lines.push('## 原字符串', '', `${fence}text`, oldText, fence, '')
    lines.push('## 新字符串', '', `${fence}text`, newText, fence, '')
  } else if (record.tool === 'apply_patch' && typeof args.input === 'string') {
    const fence = fenceFor(args.input)
    lines.push('## 补丁', '', `${fence}diff`, args.input, fence, '')
  } else {
    lines.push('## 参数', '', '```json', JSON.stringify(args, null, 2), '```', '')
  }
  lines.push('---', '', '审阅后可用 `evergreen_apply_proposal` 应用；', '')
  lines.push(record.tool === 'apply_patch'
    ? '注意：`apply_patch` 提案只记录不重放，请人工应用补丁。'
    : `重放读的是同名的 \`${record.id}.json\`——改本文件不会改变将要写入的内容。`, '')
  lines.push('放弃这个提案：删除 `' + `${record.id}.json` + '` 与本文件。', '')
  return lines.join('\n')
}

/** Persist one intercepted write as a pending proposal and return its record. */
export async function createProposal(
  ws: string,
  input: { tool: string; target: string; reason: string; args: Record<string, unknown> },
): Promise<ProposalRecord> {
  const now = new Date()
  const id = `p-${stamp(now)}-${randomBytes(2).toString('hex')}`
  const record: ProposalRecord = {
    id,
    createdAt: now.toISOString(),
    tool: input.tool,
    target: input.target,
    reason: input.reason,
    status: 'pending',
    args: input.args,
  }
  const dir = proposalsDir(ws)
  await fs.mkdir(dir, { recursive: true })
  await atomicWrite(path.join(dir, `${id}.json`), `${JSON.stringify(record, null, 2)}\n`)
  await atomicWrite(path.join(dir, `${id}.md`), renderMarkdown(record))
  return record
}

/** All proposals, newest first. */
export async function listProposals(ws: string): Promise<ProposalRecord[]> {
  const dir = proposalsDir(ws)
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch {
    return []
  }
  const records: ProposalRecord[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      records.push(JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')) as ProposalRecord)
    } catch {
      // A half-written proposal can never win the rename race; skip defensively.
    }
  }
  return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function readProposal(ws: string, id: string): Promise<ProposalRecord | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(proposalsDir(ws), `${id}.json`), 'utf8')) as ProposalRecord
  } catch {
    return undefined
  }
}

async function markApplied(ws: string, record: ProposalRecord): Promise<void> {
  record.status = 'applied'
  record.appliedAt = new Date().toISOString()
  const dir = proposalsDir(ws)
  await atomicWrite(path.join(dir, `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`)
  await atomicWrite(path.join(dir, `${record.id}.md`), renderMarkdown(record))
}

export interface ApplyResult {
  ok: boolean
  target?: string
  error?: string
}

/** Apply one pending proposal. The caller decides whether its coverage is acceptable. */
export async function applyProposal(ws: string, id: string): Promise<ApplyResult> {
  const record = await readProposal(ws, id)
  if (!record) return { ok: false, error: `没有提案 ${id}` }
  if (record.status !== 'pending') return { ok: false, error: `提案 ${id} 已是 ${record.status}` }
  const target = path.resolve(ws, record.target)
  if (!isInside(ws, target) || target === path.resolve(ws)) {
    return { ok: false, error: `提案目标在工作区外：${record.target}` }
  }
  if (isInstructions(target)) {
    return { ok: false, error: '指令层（AGENTS.md）只接受人工修改，插件不代写' }
  }
  const args = record.args

  if (record.tool === 'write') {
    if (typeof args.content !== 'string') return { ok: false, error: '提案缺少 content' }
    await atomicWrite(target, args.content)
  } else if (record.tool === 'edit') {
    const oldText = args.old_string
    const newText = args.new_string
    if (typeof oldText !== 'string' || typeof newText !== 'string') {
      return { ok: false, error: '提案缺少 old_string / new_string' }
    }
    let current: string
    try {
      current = await fs.readFile(target, 'utf8')
    } catch {
      return { ok: false, error: `目标已不存在：${record.target}` }
    }
    if (!current.includes(oldText)) return { ok: false, error: '原字符串已不在目标文件中，需人工处理' }
    const next = args.replace_all === true
      ? current.split(oldText).join(newText)
      : current.replace(oldText, newText)
    await atomicWrite(target, next)
  } else {
    return { ok: false, error: `提案工具 ${record.tool} 不支持自动应用` }
  }

  await markApplied(ws, record)
  return { ok: true, target: displayPath(ws, record.target) }
}
