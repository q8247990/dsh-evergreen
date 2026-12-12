/** Smoke tests for dsh-evergreen's file-level behaviour. Run: node --test test/ */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { workspaceEnabled, workspacePathOfAgent } from '../lib/enabled.js'
import { formatHint, recordRead, takeHint } from '../lib/hint.js'
import { evaluateGate } from '../lib/gate.js'
import { rebuildIndex } from '../lib/index-gen.js'
import { applyProposal, createProposal, listProposals } from '../lib/proposals.js'
import { readDomains, writeDomains } from '../lib/store.js'

async function workspace() {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'evergreen-smoke-'))
  await fs.writeFile(path.join(ws, 'HOSTS.md'), '# hosts\n')
  await fs.writeFile(path.join(ws, 'AGENTS.md'), '# instructions\n')
  await fs.mkdir(path.join(ws, 'docs'))
  await fs.writeFile(path.join(ws, 'docs', 'a.md'), '# a\n')
  await fs.writeFile(path.join(ws, 'docs', 'b.md'), '# b\n')
  return ws
}

const DOMAINS = [
  { name: '托管主机', paths: ['HOSTS.md'] },
  { name: '文档', paths: ['docs'] },
]

test('registry and generated overlay, including legacy records', async () => {
  const ws = await workspace()
  await writeDomains(ws, DOMAINS)
  const domains = await readDomains(ws)
  assert.equal(domains.length, 2)
  const { docCount, overlay } = await rebuildIndex(ws, domains)
  assert.equal(docCount, 3)
  assert.equal(overlay.status, 'written')
  const overlayText = await fs.readFile(path.join(ws, 'AGENTS.local.md'), 'utf8')
  assert.match(overlayText, /「文档」docs（2 篇）/)
  await assert.rejects(fs.stat(path.join(ws, '.dsh-evergreen', 'index.md')), /ENOENT/)

  await fs.writeFile(
    path.join(ws, '.dsh-evergreen', 'domains.json'),
    JSON.stringify([{ id: 'legacy', owner: 'x', roots: ['docs'], writeScopes: ['docs'] }]),
  )
  const migrated = await readDomains(ws)
  assert.deepEqual(migrated, [{ name: 'legacy', paths: ['docs'] }])
})

test('legacy .dsh/memory migrates to .dsh-evergreen when it is ours', async () => {
  const ws = await workspace()
  const legacy = path.join(ws, '.dsh', 'memory')
  await fs.mkdir(legacy, { recursive: true })
  await fs.writeFile(
    path.join(legacy, 'domains.json'),
    JSON.stringify([{ name: '旧领域', paths: ['HOSTS.md'] }]),
  )
  await fs.writeFile(path.join(legacy, 'index.md'), '# Evergreen index\n\nold\n')
  const { memoryDir } = await import('../lib/paths.js')
  assert.equal(memoryDir(ws), path.join(ws, '.dsh-evergreen'))
  assert.equal((await readDomains(ws))[0].name, '旧领域')
  await assert.rejects(fs.stat(legacy), /ENOENT/)
  await assert.rejects(fs.stat(path.join(ws, '.dsh-evergreen', 'index.md')), /ENOENT/)
})

test('legacy .dsh/dsh-evergreen migrates to .dsh-evergreen', async () => {
  const ws = await workspace()
  const legacy = path.join(ws, '.dsh', 'dsh-evergreen')
  await fs.mkdir(legacy, { recursive: true })
  await fs.writeFile(
    path.join(legacy, 'domains.json'),
    JSON.stringify([{ name: '旧布局', paths: ['HOSTS.md'] }]),
  )
  const { memoryDir } = await import('../lib/paths.js')
  assert.equal(memoryDir(ws), path.join(ws, '.dsh-evergreen'))
  assert.equal((await readDomains(ws))[0].name, '旧布局')
  await assert.rejects(fs.stat(legacy), /ENOENT/)
})

test('a foreign .dsh/memory directory is left alone', async () => {
  const ws = await workspace()
  const legacy = path.join(ws, '.dsh', 'memory')
  await fs.mkdir(legacy, { recursive: true })
  await fs.writeFile(path.join(legacy, 'notes.md'), '# another plugin\n')
  const { memoryDir } = await import('../lib/paths.js')
  assert.equal(memoryDir(ws), path.join(ws, '.dsh-evergreen'))
  assert.equal(await fs.readFile(path.join(legacy, 'notes.md'), 'utf8'), '# another plugin\n')
  assert.equal((await readDomains(ws)).length, 0)
})

test('gate allows covered paths and plugin state, refuses uncovered and instructions', async () => {
  const ws = await workspace()
  assert.deepEqual(evaluateGate({ ws, domains: DOMAINS, targets: ['HOSTS.md'] }), { allow: true })
  assert.deepEqual(evaluateGate({ ws, domains: DOMAINS, targets: ['docs/a.md'] }), { allow: true })
  assert.deepEqual(evaluateGate({ ws, domains: DOMAINS, targets: ['.dsh-evergreen/dreams.md'] }), { allow: true })

  const uncovered = evaluateGate({ ws, domains: DOMAINS, targets: ['docs-extra/x.md'] })
  assert.equal(uncovered.allow, false)
  assert.match(uncovered.reasons[0], /还没有被任何领域覆盖（相近：「文档」/)

  const far = evaluateGate({ ws, domains: DOMAINS, targets: ['misc/x.md'] })
  assert.equal(far.allow, false)
  assert.match(far.reasons[0], /还没有被任何领域覆盖/)

  const instructions = evaluateGate({ ws, domains: DOMAINS, targets: ['AGENTS.md'] })
  assert.equal(instructions.allow, false)
  assert.match(instructions.reasons[0], /指令层/)

  const localOverlay = evaluateGate({ ws, domains: DOMAINS, targets: ['AGENTS.local.md'] })
  assert.equal(localOverlay.allow, false)
  assert.match(localOverlay.reasons[0], /指令层/)

  const registry = evaluateGate({ ws, domains: DOMAINS, targets: ['.dsh-evergreen/domains.json'] })
  assert.equal(registry.allow, false)
  assert.match(registry.reasons[0], /evergreen_open_domain/)

  const empty = evaluateGate({ ws, domains: [], targets: ['notes/x.md'] })
  assert.equal(empty.allow, false)
  assert.match(empty.reasons[0], /还没有领域/)
})

test('domain docs under .dsh-evergreen/docs still need a domain', async () => {
  const ws = await workspace()
  const target = '.dsh-evergreen/docs/notes.md'
  const closed = evaluateGate({ ws, domains: DOMAINS, targets: [target] })
  assert.equal(closed.allow, false)
  const covered = evaluateGate({
    ws,
    domains: [...DOMAINS, { name: '知识', paths: ['.dsh-evergreen/docs'] }],
    targets: [target],
  })
  assert.deepEqual(covered, { allow: true })
})

test('gate reports another owner\'s Team claim as the reason', async () => {
  const ws = await workspace()
  const claims = new Map([[path.join(ws, 'notes/x.md'), '已被任务 #7「改 HOSTS」占用（owner: 别的会话）']])
  const refused = evaluateGate({ ws, domains: DOMAINS, targets: ['notes/x.md'], claims })
  assert.equal(refused.allow, false)
  assert.match(refused.reasons[0], /任务 #7/)
})

test('open creates by name, extends the same name, and reuses full coverage', async () => {
  const ws = await workspace()
  const { openDomain } = await import('../lib/lifecycle.js')

  const first = await openDomain(ws, '托管主机', ['HOSTS.md'])
  assert.equal(first.created, true)
  assert.equal(first.domain.name, '托管主机')

  const extended = await openDomain(ws, '托管主机', ['docs/a.md'])
  assert.equal(extended.created, false)
  assert.deepEqual(extended.domain.paths, ['HOSTS.md', 'docs/a.md'])

  const covered = await openDomain(ws, '另一个名字', ['HOSTS.md', 'docs/a.md'])
  assert.equal(covered.created, false)
  assert.deepEqual(covered.coveredBy, ['托管主机'])

  const nearby = await openDomain(ws, '主机备查', ['HOSTS_BACKUP.md'])
  assert.equal(nearby.created, true)
  assert.ok(nearby.nearby.some(item => item.domain.name === '托管主机'))
})

test('write proposal survives interception, lists, and applies', async () => {
  const ws = await workspace()
  const record = await createProposal(ws, {
    tool: 'write',
    target: 'notes/new.md',
    reason: '还没有被任何领域覆盖',
    args: { file_path: 'notes/new.md', content: '# new\n' },
  })
  const pending = await listProposals(ws)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].id, record.id)
  const md = await fs.readFile(path.join(ws, '.dsh-evergreen', 'proposals', `${record.id}.md`), 'utf8')
  assert.match(md, /# 写入提案/)
  assert.match(md, /# new/)
  // The human view must say what is actually replayed, and how to drop a proposal.
  assert.match(md, /重放读的是同名的/)
  assert.ok(md.includes(`${record.id}.json`))
  assert.doesNotMatch(md, /直接删除本文件即视为放弃/)

  const applied = await applyProposal(ws, record.id)
  assert.equal(applied.ok, true)
  assert.equal(await fs.readFile(path.join(ws, 'notes', 'new.md'), 'utf8'), '# new\n')
  assert.equal((await listProposals(ws))[0].status, 'applied')
  assert.equal((await applyProposal(ws, record.id)).ok, false)
})

test('a proposal targeting AGENTS.md is never applied by the plugin', async () => {
  const ws = await workspace()
  const record = await createProposal(ws, {
    tool: 'write',
    target: 'AGENTS.md',
    reason: '指令层，写入只走提案',
    args: { file_path: 'AGENTS.md', content: '# changed\n' },
  })
  const result = await applyProposal(ws, record.id)
  assert.equal(result.ok, false)
  assert.match(result.error, /指令层/)
  assert.equal(await fs.readFile(path.join(ws, 'AGENTS.md'), 'utf8'), '# instructions\n')
})

test('index counts a document once even when areas overlap', async () => {
  const ws = await workspace()
  const overlapping = [
    { name: '文档', paths: ['docs'] },
    { name: '单篇', paths: ['docs/a.md'] },
  ]
  const { docCount } = await rebuildIndex(ws, overlapping)
  assert.equal(docCount, 2)
})

test('edit proposal applies only while the old string still exists', async () => {
  const ws = await workspace()
  const record = await createProposal(ws, {
    tool: 'edit',
    target: 'docs/a.md',
    reason: '未覆盖',
    args: { file_path: 'docs/a.md', old_string: '# a', new_string: '# A' },
  })
  assert.equal((await applyProposal(ws, record.id)).ok, true)
  assert.equal(await fs.readFile(path.join(ws, 'docs', 'a.md'), 'utf8'), '# A\n')

  const stale = await createProposal(ws, {
    tool: 'edit',
    target: 'docs/a.md',
    reason: '未覆盖',
    args: { file_path: 'docs/a.md', old_string: '# gone', new_string: '# x' },
  })
  const failed = await applyProposal(ws, stale.id)
  assert.equal(failed.ok, false)
  assert.match(failed.error, /原字符串已不在/)
})

test('freshness hint is one line under 120 characters', () => {
  const one = formatHint([{ rel: 'docs/status.md', time: '11:07' }])
  assert.ok(one.length <= 120)
  assert.match(one, /docs\/status\.md/)

  const many = formatHint(
    Array.from({ length: 3 }, (_, index) => ({
      rel: `docs/very-long-knowledge-file-name-${index}.md`,
      time: '11:07',
    })),
    9,
  )
  assert.ok(many.length <= 120)
  assert.match(many, /9 个已读文件有更新/)

  const deleted = formatHint([{ rel: 'docs/gone.md', time: '已不存在' }])
  assert.equal(deleted, '[常青] docs/gone.md 已不存在（可能被删除或移动）。')
})

test('takeHint reports a changed read exactly once', async () => {
  const ws = await workspace()
  const session = {}
  const abs = path.join(ws, 'docs', 'a.md')
  const stat = await fs.stat(abs)
  recordRead(session, abs, stat.mtimeMs)
  assert.equal(await takeHint(session, ws), undefined)

  const later = stat.mtimeMs + 60_000
  await fs.utimes(abs, new Date(later), new Date(later))
  const hint = await takeHint(session, ws)
  assert.ok(hint)
  assert.match(hint, /docs\/a\.md/)
  assert.equal(await takeHint(session, ws), undefined)
})

test('dream prompt is bounded and names the workspace', async () => {
  const { dreamPrompt } = await import('../lib/dream.js')
  const ws = '/tmp/example-ws'
  const prompt = dreamPrompt(ws, DOMAINS, false)
  assert.match(prompt, /\/tmp\/example-ws/)
  assert.match(prompt, /≤3 分钟、≤50 条目/)
  assert.match(prompt, /dreams\.md/)
  assert.match(prompt, /evergreen_merge_domains/)
  assert.match(prompt, /evergreen_split_domain/)
  assert.doesNotMatch(prompt, /unfiled/)
  assert.match(prompt, /AGENTS\.local\.md/)
  assert.match(prompt, /「文档」/)
  const deep = dreamPrompt(ws, [], true)
  assert.match(deep, /≤15 分钟、≤200 条目/)
  assert.match(deep, /还没有领域/)
})

test('dream scheduling is idempotent: create once, then edit the same task', async () => {
  const ws = await workspace()
  const { upsertDream } = await import('../lib/dream.js')
  const created = []
  const edits = []
  const schedule = {
    async view() {
      return created.length === 0 ? { code: 'schedule_not_found' } : { id: created[0].id, updatedAt: 'v1' }
    },
    async create(request) {
      created.push({ id: 'task-7', request })
      return { id: 'task-7' }
    },
    async edit(request) {
      edits.push(request)
      return { id: 'task-7' }
    },
  }
  const first = await upsertDream(schedule, ws, 'session-1', { everyHours: 24, deep: false, title: '梦' }, DOMAINS)
  assert.deepEqual(first, { taskId: 'task-7', created: true })
  const second = await upsertDream(schedule, ws, 'session-1', { everyHours: 6, deep: true, title: '梦' }, DOMAINS)
  assert.deepEqual(second, { taskId: 'task-7', created: false })
  assert.equal(created.length, 1)
  assert.equal(edits.length, 1)
  const stored = JSON.parse(await fs.readFile(path.join(ws, '.dsh-evergreen', 'dream.json'), 'utf8'))
  assert.equal(stored.everyHours, 6)
  assert.equal(stored.deep, true)
})

test('dream retries an edit after a schedule conflict instead of duplicating', async () => {
  const ws = await workspace()
  const { upsertDream } = await import('../lib/dream.js')
  await fs.mkdir(path.join(ws, '.dsh-evergreen'), { recursive: true })
  await fs.writeFile(
    path.join(ws, '.dsh-evergreen', 'dream.json'),
    JSON.stringify({ taskId: 'task-9', everyHours: 24, deep: false, title: '梦' }),
  )
  let views = 0
  let edits = 0
  let creates = 0
  const schedule = {
    async view() {
      views += 1
      return { id: 'task-9', updatedAt: `v${views}` }
    },
    async edit() {
      edits += 1
      return edits === 1 ? { code: 'schedule_conflict' } : { id: 'task-9' }
    },
    async create() {
      creates += 1
      return { id: 'new' }
    },
  }
  const result = await upsertDream(schedule, ws, 'session-1', { everyHours: 6, deep: false, title: '梦' }, [])
  assert.deepEqual(result, { taskId: 'task-9', created: false })
  assert.equal(views, 2)
  assert.equal(edits, 2)
  assert.equal(creates, 0)
})

test('team claims name the other owner and ignore own tasks', async () => {
  const { teamClaims } = await import('../lib/teams.js')
  const ws = '/tmp/ws'
  const tasks = [
    { id: '3', subject: '改 misc', status: 'in_progress', ownerId: 'other', ownerName: '别的会话', writeScopes: ['misc'] },
    { id: '4', subject: '改 notes', status: 'pending', ownerId: 'me', writeScopes: ['notes'] },
    { id: '5', subject: '已完成', status: 'completed', ownerId: 'other', writeScopes: ['done'] },
  ]
  const ctx = { agentTeams: { listTasks: () => tasks } }
  const agent = { session: { header: { id: 'me' } } }
  const claims = teamClaims(ctx, agent, ws, ['misc/a.md', 'notes/a.md', 'done/a.md'])
  assert.equal(claims.size, 1)
  assert.match(claims.get('/tmp/ws/misc/a.md'), /任务 #3/)
  assert.equal(teamClaims({}, agent, ws, ['misc/a.md']).size, 0)
})

test('merging areas unions paths, merges history, and archives the sources', async () => {
  const ws = await workspace()
  const { openDomain, mergeDomains } = await import('../lib/lifecycle.js')
  const { appendHistory } = await import('../lib/history.js')
  await openDomain(ws, '文档', ['docs'])
  await openDomain(ws, '主机', ['HOSTS.md'])
  await openDomain(ws, '备忘', ['notes'])
  await appendHistory(ws, '文档', 'docs/a.md', 'write')
  await appendHistory(ws, '主机', 'HOSTS.md', 'edit')

  const result = await mergeDomains(ws, '备忘', ['文档', '主机'])
  assert.equal(result.ok, true)
  assert.deepEqual(result.merged.sort(), ['主机', '文档'].sort())
  assert.deepEqual(result.record.paths.sort(), ['HOSTS.md', 'docs', 'notes'].sort())
  assert.equal(result.archivedHistory.length, 2)

  const domains = await readDomains(ws)
  assert.equal(domains.length, 1)
  assert.equal(domains[0].name, '备忘')

  const history = await fs.readFile(path.join(ws, '.dsh-evergreen', 'history', '备忘.md'), 'utf8')
  assert.match(history, /合并自 文档/)
  assert.match(history, /合并自 主机/)
  assert.match(history, /docs\/a\.md/)
  assert.match(history, /HOSTS\.md/)

  const archive = await fs.readdir(path.join(ws, '.dsh-evergreen', 'history', 'archive'))
  assert.equal(archive.length, 2)
  const overlayText = await fs.readFile(path.join(ws, 'AGENTS.local.md'), 'utf8')
  assert.match(overlayText, /「备忘」/)
})

test('rename moves the name and history; remove retires without deleting documents', async () => {
  const ws = await workspace()
  const { openDomain, renameDomain, removeDomain } = await import('../lib/lifecycle.js')
  const { appendHistory } = await import('../lib/history.js')
  await openDomain(ws, '文档', ['docs'])
  await appendHistory(ws, '文档', 'docs/a.md', 'write')

  const renamed = await renameDomain(ws, '文档', '知识库')
  assert.equal(renamed.ok, true)
  assert.equal((await readDomains(ws))[0].name, '知识库')
  const history = await fs.readFile(path.join(ws, '.dsh-evergreen', 'history', '知识库.md'), 'utf8')
  assert.match(history, /docs\/a\.md/)

  const removed = await removeDomain(ws, '知识库')
  assert.equal(removed.ok, true)
  assert.equal((await readDomains(ws)).length, 0)
  assert.ok((await fs.stat(path.join(ws, 'docs', 'a.md'))).isFile())
})

test('splitting an area partitions old paths, archives history, and keeps docs', async () => {
  const ws = await workspace()
  const { openDomain, splitDomain } = await import('../lib/lifecycle.js')
  const { appendHistory } = await import('../lib/history.js')
  await openDomain(ws, '推理栈', ['HOSTS.md', 'docs/a.md'])
  await appendHistory(ws, '推理栈', 'HOSTS.md', 'write')
  await fs.writeFile(path.join(ws, 'HARDWARE.md'), '# hw\n')

  const result = await splitDomain(ws, '推理栈', [
    { name: '推理栈', paths: ['HOSTS.md'] },
    { name: '硬件约束', paths: ['HARDWARE.md', 'docs/a.md'] },
  ])
  assert.equal(result.ok, true)
  assert.equal(result.parts.length, 2)
  const domains = await readDomains(ws)
  assert.deepEqual(domains.map(domain => domain.name).sort(), ['硬件约束', '推理栈'].sort())

  const archive = await fs.readdir(path.join(ws, '.dsh-evergreen', 'history', 'archive'))
  assert.ok(archive.some(file => file.includes('split')))
  const history = await fs.readFile(path.join(ws, '.dsh-evergreen', 'history', '硬件约束.md'), 'utf8')
  assert.match(history, /从「推理栈」拆出/)
  assert.equal(await fs.readFile(path.join(ws, 'docs', 'a.md'), 'utf8'), '# a\n')
  const overlayText = await fs.readFile(path.join(ws, 'AGENTS.local.md'), 'utf8')
  assert.match(overlayText, /硬件约束/)
})

test('split refuses to drop old paths, reuse a taken name, or add a far path', async () => {
  const ws = await workspace()
  const { openDomain, splitDomain } = await import('../lib/lifecycle.js')
  await openDomain(ws, '推理栈', ['HOSTS.md', 'docs/a.md'])
  await openDomain(ws, '别的领域', ['docs/b.md'])

  const dropped = await splitDomain(ws, '推理栈', [
    { name: '推理栈', paths: ['HOSTS.md'] },
    { name: '硬件约束', paths: ['docs/b.md'] },
  ])
  assert.equal(dropped.ok, false)
  assert.match(dropped.error, /旧路径 docs\/a\.md 没有分到任何部分/)

  const duplicate = await splitDomain(ws, '推理栈', [
    { name: '推理栈', paths: ['HOSTS.md', 'docs/a.md'] },
    { name: '重复', paths: ['docs/a.md'] },
  ])
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.error, /同时分给/)

  const ok = await splitDomain(ws, '推理栈', [
    { name: '推理栈', paths: ['HOSTS.md'] },
    { name: '硬件约束', paths: ['docs/a.md'] },
  ])
  assert.equal(ok.ok, true)

  const taken = await splitDomain(ws, '硬件约束', [
    { name: '硬件约束', paths: ['docs/a.md'] },
    { name: '别的领域', paths: ['HARDWARE.md'] },
  ])
  assert.equal(taken.ok, false)
  assert.match(taken.error, /已存在/)

  const far = await splitDomain(ws, '硬件约束', [
    { name: '硬件约束', paths: ['docs/a.md'] },
    { name: '远处', paths: ['misc/x.md'] },
  ])
  assert.equal(far.ok, false)
  assert.match(far.error, /不在旧领域/)

  const missing = await splitDomain(ws, '硬件约束', [
    { name: '硬件约束', paths: ['docs/a.md'] },
  ])
  assert.equal(missing.ok, false)
  assert.match(missing.error, /至少需要两个部分/)
})

test('split can replace a directory path with all of its files', async () => {
  const ws = await workspace()
  const { openDomain, splitDomain } = await import('../lib/lifecycle.js')
  await openDomain(ws, '文档', ['docs'])

  const partial = await splitDomain(ws, '文档', [
    { name: 'A', paths: ['docs/a.md'] },
    { name: 'B', paths: ['docs/c.md'] },
  ])
  assert.equal(partial.ok, false)
  assert.match(partial.error, /docs\/b\.md 未被任何部分覆盖/)

  const result = await splitDomain(ws, '文档', [
    { name: 'A', paths: ['docs/a.md'] },
    { name: 'B', paths: ['docs/b.md'] },
  ])
  assert.equal(result.ok, true)
  const domains = await readDomains(ws)
  assert.deepEqual(domains.map(domain => domain.name).sort(), ['A', 'B'])
})

test('index generation writes an injected AGENTS.local.md overlay', async () => {
  const ws = await workspace()
  const { overlay } = await rebuildIndex(ws, DOMAINS)
  assert.equal(overlay.status, 'written')
  const text = await fs.readFile(path.join(ws, 'AGENTS.local.md'), 'utf8')
  assert.match(text, /generated by dsh-evergreen/)
  assert.match(text, /\.dsh-evergreen\/domains\.json/)
  assert.match(text, /「托管主机」HOSTS\.md（1 篇）/)
  assert.match(text, /「文档」docs（2 篇）/)
})

test('a legacy generated index.md is removed, a hand-written one is kept', async () => {
  const ws = await workspace()
  const dir = path.join(ws, '.dsh-evergreen')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'index.md'), '# Evergreen index\n\nold\n')
  await rebuildIndex(ws, DOMAINS)
  await assert.rejects(fs.stat(path.join(dir, 'index.md')), /ENOENT/)

  await fs.writeFile(path.join(dir, 'index.md'), '# my notes\n')
  await rebuildIndex(ws, DOMAINS)
  assert.equal(await fs.readFile(path.join(dir, 'index.md'), 'utf8'), '# my notes\n')
})

test('generated overlay never overwrites a human AGENTS.local.md', async () => {
  const ws = await workspace()
  const file = path.join(ws, 'AGENTS.local.md')
  await fs.writeFile(file, '# my local overlay\n')
  const { overlay } = await rebuildIndex(ws, DOMAINS)
  assert.equal(overlay.status, 'skipped')
  assert.match(overlay.reason, /非 dsh-evergreen/)
  assert.equal(await fs.readFile(file, 'utf8'), '# my local overlay\n')
})

test('generated overlay is removed when the workspace has no domains', async () => {
  const ws = await workspace()
  await rebuildIndex(ws, DOMAINS)
  const file = path.join(ws, 'AGENTS.local.md')
  assert.ok((await fs.stat(file)).isFile())
  const { overlay } = await rebuildIndex(ws, [])
  assert.equal(overlay.status, 'removed')
  await assert.rejects(fs.stat(file), /ENOENT/)
})

test('a proposal targeting AGENTS.local.md is never applied by the plugin', async () => {
  const ws = await workspace()
  const record = await createProposal(ws, {
    tool: 'write',
    target: 'AGENTS.local.md',
    reason: '指令层，写入只走提案',
    args: { file_path: 'AGENTS.local.md', content: '# changed\n' },
  })
  const result = await applyProposal(ws, record.id)
  assert.equal(result.ok, false)
  assert.match(result.error, /指令层/)
})

test('history filenames stay readable and safe for odd names', async () => {
  const { historyLabel } = await import('../lib/label.js')
  assert.equal(historyLabel('NAS 与访问通道'), 'NAS 与访问通道')
  assert.match(historyLabel('a/b:c'), /^a-b-c-[0-9a-f]{6}$/)
})

test('workspace allowlist: empty and * mean all, otherwise exact paths', () => {
  assert.equal(workspaceEnabled('/home/me/ops', []), true)
  assert.equal(workspaceEnabled('/home/me/ops', ['*']), true)
  assert.equal(workspaceEnabled('/home/me/ops', ['/home/me/ops']), true)
  assert.equal(workspaceEnabled('/home/me/ops', ['/home/me/ops2']), false)
  // path spelling is resolved, so a trailing slash or a relative segment still matches.
  assert.equal(workspaceEnabled('/home/me/ops/', ['/home/me/./ops']), true)
  // `~` expands to the current user's home directory in the config list.
  assert.equal(workspaceEnabled(path.join(os.homedir(), 'ops'), ['~/ops']), true)
})

test('activation resolves the workspace from the agent session cwd', () => {
  const agent = { session: { header: { cwd: '/home/me/notes' } } }
  assert.equal(workspacePathOfAgent(agent), '/home/me/notes')
  assert.equal(workspacePathOfAgent({}), process.cwd())
})
