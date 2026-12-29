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
  } else if (record.tool === 'str_replace_editor') {
    const command = args.command
    if (command === 'create') {
      const content = typeof args.file_text === 'string' ? args.file_text : ''
      const fence = fenceFor(content)
      lines.push('## 拟创建内容', '', `${fence}markdown`, content, fence, '')
    } else if (command === 'str_replace') {
      const oldText = typeof args.old_str === 'string' ? args.old_str : ''
      const newText = typeof args.new_str === 'string' ? args.new_str : ''
      const fence = fenceFor(`${oldText}\n${newText}`)
      lines.push('## 原字符串', '', `${fence}text`, oldText, fence, '')
      lines.push('## 新字符串', '', `${fence}text`, newText, fence, '')
    } else if (command === 'insert') {
      const newText = typeof args.new_str === 'string' ? args.new_str : ''
      const fence = fenceFor(newText)
      lines.push(`## 在第 ${String(args.insert_line)} 行后插入`, '', `${fence}text`, newText, fence, '')
    } else {
      lines.push('## 参数', '', '```json', JSON.stringify(args, null, 2), '```', '')
    }
  } else if (record.tool === 'apply_patch' && typeof args.input === 'string') {
    const fence = fenceFor(args.input)
    lines.push('## 补丁', '', `${fence}diff`, args.input, fence, '')
  } else {
    lines.push('## 参数', '', '```json', JSON.stringify(args, null, 2), '```', '')
  }
  lines.push('---', '', '审阅后可用 `evergreen_apply_proposal` 应用；', '')
  lines.push(record.tool === 'apply_patch'
    ? '注意：`apply_patch` 提案只记录不重放，请人工应用补丁。'
    : ['write', 'edit', 'str_replace_editor'].includes(record.tool)
      ? `重放读的是同名的 \`${record.id}.json\`——改本文件不会改变将要写入的内容。`
      : `注意：工具 \`${record.tool}\` 的提案只记录，插件不自动重放，请人工应用。`, '')
  lines.push('放弃这个提案：删除 `' + `${record.id}.json` + '` 与本文件。', '')
  return lines.join('\n')
}

async function targetStateOf(file: string): Promise<ProposalRecord['targetState']> {
  try {
    const stat = await fs.stat(file)
    return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { exists: false } : undefined
  }
}

function sameTargetState(
  recorded: ProposalRecord['targetState'],
  current: ProposalRecord['targetState'],
): boolean {
  if (recorded === undefined || current === undefined) return true
  if (recorded.exists !== current.exists) return false
  if (!recorded.exists) return true
  return recorded.mtimeMs === current.mtimeMs && recorded.size === current.size
}

/** Persist one intercepted write as a pending proposal and return its record. */
export async function createProposal(
  ws: string,
  input: { tool: string; target: string; reason: string; args: Record<string, unknown> },
): Promise<ProposalRecord> {
  const now = new Date()
  const id = `p-${stamp(now)}-${randomBytes(2).toString('hex')}`
  const record: ProposalRecord = {
    version: 1,
    id,
    createdAt: now.toISOString(),
    tool: input.tool,
    target: input.target,
    reason: input.reason,
    status: 'pending',
    args: input.args,
  }
  const targetState = await targetStateOf(path.resolve(ws, input.target))
  if (targetState !== undefined) record.targetState = targetState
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
  return records.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
}

export async function readProposal(ws: string, id: string): Promise<ProposalRecord | undefined> {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return undefined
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
  const currentState = await targetStateOf(target)
  if (!sameTargetState(record.targetState, currentState)) {
    return { ok: false, error: `目标在提案生成后已变化：${record.target}；请重新读取后再处理这个提案` }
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
    if (oldText.length === 0) return { ok: false, error: 'old_string 为空，不能应用' }
    const occurrences = current.split(oldText).length - 1
    if (args.replace_all !== true && occurrences > 1) {
      return { ok: false, error: `原字符串在目标文件中出现 ${String(occurrences)} 次，不是唯一匹配；需人工处理` }
    }
    const next = args.replace_all === true
      ? current.split(oldText).join(newText)
      : current.replace(oldText, newText)
    await atomicWrite(target, next)
  } else if (record.tool === 'str_replace_editor') {
    const command = args.command
    if (command === 'create') {
      if (currentState?.exists === true) return { ok: false, error: `create 目标已存在：${record.target}` }
      if (typeof args.file_text !== 'string') return { ok: false, error: '提案缺少 file_text' }
      await atomicWrite(target, args.file_text)
    } else if (command === 'str_replace') {
      if (args.new_str === null) return { ok: false, error: 'str_replace 的 new_str 不能为 null；请删除该字段' }
      if (typeof args.old_str !== 'string') return { ok: false, error: '提案缺少 old_str' }
      const newText = typeof args.new_str === 'string' ? args.new_str : ''
      let current: string
      try {
        current = await fs.readFile(target, 'utf8')
      } catch {
        return { ok: false, error: `目标已不存在：${record.target}` }
      }
      const at = current.indexOf(args.old_str)
      if (at < 0) return { ok: false, error: 'old_str 已不在目标文件中，需人工处理' }
      if (current.indexOf(args.old_str, at + 1) >= 0) {
        return { ok: false, error: 'old_str 在目标文件中不是唯一匹配，需人工处理' }
      }
      await atomicWrite(target, current.slice(0, at) + newText + current.slice(at + args.old_str.length))
    } else if (command === 'insert') {
      if (!Number.isInteger(args.insert_line)) return { ok: false, error: '提案缺少 insert_line' }
      if (typeof args.new_str !== 'string') return { ok: false, error: '提案缺少 new_str' }
      let current: string
      try {
        current = await fs.readFile(target, 'utf8')
      } catch {
        return { ok: false, error: `目标已不存在：${record.target}` }
      }
      const lines = current.split('\n')
      const at = args.insert_line as number
      if (at < 0 || at > lines.length) {
        return { ok: false, error: `insert_line ${String(at)} 超出文件行数范围 [0, ${String(lines.length)}]` }
      }
      lines.splice(at, 0, ...args.new_str.split('\n'))
      await atomicWrite(target, lines.join('\n'))
    } else {
      return { ok: false, error: `str_replace_editor 提案的 command 不受支持：${String(command)}` }
    }
  } else {
    return { ok: false, error: `提案工具 ${record.tool} 不支持自动应用` }
  }

  await markApplied(ws, record)
  return { ok: true, target: displayPath(ws, record.target) }
}
