/** Smoke tests for dsh-evergreen's file-level behaviour. Run: node --test test/ */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { formatHint, recordRead, takeHint } from '../lib/hint.js'
import { evaluateGate } from '../lib/gate.js'
import { rebuildIndex } from '../lib/index-gen.js'
import { applyProposal, createProposal, listProposals } from '../lib/proposals.js'
import { readDomains, writeDomains } from '../lib/store.js'

async function workspace() {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'evergreen-smoke-'))
  await fs.writeFile(path.join(ws, 'HOSTS.md'), '# hosts\n')
  await fs.mkdir(path.join(ws, 'docs'))
  await fs.writeFile(path.join(ws, 'docs', 'a.md'), '# a\n')
  await fs.writeFile(path.join(ws, 'docs', 'b.md'), '# b\n')
  return ws
}

const DOMAINS = [
  {
    id: 'hosts',
    owner: 'me',
    roots: ['HOSTS.md'],
    writeScopes: ['HOSTS.md'],
    driveMode: 'session',
  },
  {
    id: 'docs',
    owner: 'me',
    roots: ['docs'],
    writeScopes: ['docs'],
    driveMode: 'session',
  },
]

test('registry and index generation', async () => {
  const ws = await workspace()
  await writeDomains(ws, DOMAINS)
  const domains = await readDomains(ws)
  assert.equal(domains.length, 2)
  const { docCount, markdown } = await rebuildIndex(ws, domains)
  assert.equal(docCount, 3)
  assert.match(markdown, /\| docs \| me \|/)
  assert.match(markdown, /`docs\/a\.md`/)
  const onDisk = await fs.readFile(path.join(ws, '.dsh', 'memory', 'index.md'), 'utf8')
  assert.equal(onDisk, markdown)
})

test('gate allows domain scopes and plugin state, refuses everything else', async () => {
  const ws = await workspace()
  assert.deepEqual(evaluateGate({ ws, domains: DOMAINS, targets: ['HOSTS.md'] }), { allow: true })
  assert.deepEqual(
    evaluateGate({ ws, domains: DOMAINS, targets: ['docs/a.md'] }),
    { allow: true },
  )
  assert.deepEqual(
    evaluateGate({ ws, domains: DOMAINS, targets: ['.dsh/memory/dreams.md'] }),
    { allow: true },
  )
  const refused = evaluateGate({ ws, domains: DOMAINS, targets: ['notes/x.md'] })
  assert.equal(refused.allow, false)
  assert.match(refused.reasons[0], /notes\/x\.md 不在任何领域的写权内/)

  const registry = evaluateGate({ ws, domains: DOMAINS, targets: ['.dsh/memory/domains.json'] })
  assert.equal(registry.allow, false)
  assert.match(registry.reasons[0], /evergreen_register_domain/)
})

test('gate reports another owner\'s Team claim as the reason', async () => {
  const ws = await workspace()
  const claims = new Map([[path.join(ws, 'notes/x.md'), '已被任务 #7「改 HOSTS」占用（owner: 别的会话）']])
  const refused = evaluateGate({ ws, domains: DOMAINS, targets: ['notes/x.md'], claims })
  assert.equal(refused.allow, false)
  assert.match(refused.reasons[0], /任务 #7/)
})

test('write proposal survives interception, lists, and applies', async () => {
  const ws = await workspace()
  const record = await createProposal(ws, {
    tool: 'write',
    target: 'notes/new.md',
    reason: '不在写权内',
    args: { file_path: 'notes/new.md', content: '# new\n' },
  })
  const pending = await listProposals(ws)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].id, record.id)
  const md = await fs.readFile(path.join(ws, '.dsh', 'memory', 'proposals', `${record.id}.md`), 'utf8')
  assert.match(md, /# 写入提案/)
  assert.match(md, /# new/)

  const applied = await applyProposal(ws, record.id)
  assert.equal(applied.ok, true)
  assert.equal(await fs.readFile(path.join(ws, 'notes', 'new.md'), 'utf8'), '# new\n')
  assert.equal((await listProposals(ws))[0].status, 'applied')
  assert.equal((await applyProposal(ws, record.id)).ok, false)
})

test('edit proposal applies only while the old string still exists', async () => {
  const ws = await workspace()
  const record = await createProposal(ws, {
    tool: 'edit',
    target: 'docs/a.md',
    reason: '他域写入',
    args: { file_path: 'docs/a.md', old_string: '# a', new_string: '# A' },
  })
  assert.equal((await applyProposal(ws, record.id)).ok, true)
  assert.equal(await fs.readFile(path.join(ws, 'docs', 'a.md'), 'utf8'), '# A\n')

  const stale = await createProposal(ws, {
    tool: 'edit',
    target: 'docs/a.md',
    reason: '他域写入',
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
  assert.match(deleted, /已不存在/)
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
  const deep = dreamPrompt(ws, [], true)
  assert.match(deep, /≤15 分钟、≤200 条目/)
  assert.match(deep, /还没有注册领域/)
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
  const stored = JSON.parse(await fs.readFile(path.join(ws, '.dsh', 'memory', 'dream.json'), 'utf8'))
  assert.equal(stored.everyHours, 6)
  assert.equal(stored.deep, true)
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

test('write scopes must be disjoint across domains', async () => {
  const ws = await workspace()
  const { upsertDomain } = await import('../lib/lifecycle.js')
  const first = await upsertDomain(ws, {
    id: 'docs', owner: 'me', roots: ['docs'], writeScopes: ['docs'], driveMode: 'session',
  })
  assert.equal(first.created, true)

  const nested = await upsertDomain(ws, {
    id: 'a', owner: 'me', roots: ['docs/a.md'], writeScopes: ['docs/a.md'], driveMode: 'session',
  })
  assert.equal(nested.created, false)
  assert.equal(nested.conflicts.length, 1)
  assert.match(formatConflictText(nested.conflicts), /docs\/a\.md.*docs/)

  const disjoint = await upsertDomain(ws, {
    id: 'hosts', owner: 'me', roots: ['HOSTS.md'], writeScopes: ['HOSTS.md'], driveMode: 'session',
  })
  assert.equal(disjoint.created, true)
})

function formatConflictText(conflicts) {
  return conflicts.map(c => `${c.scope} ${c.otherScope} ${c.other}`).join(';')
}

test('merging domains unions roots, merges history, and archives the sources', async () => {
  const ws = await workspace()
  const { upsertDomain, mergeDomains } = await import('../lib/lifecycle.js')
  const { appendHistory } = await import('../lib/history.js')
  await upsertDomain(ws, { id: 'docs', owner: 'me', roots: ['docs'], writeScopes: ['docs'], driveMode: 'session' })
  await upsertDomain(ws, { id: 'hosts', owner: 'me', roots: ['HOSTS.md'], writeScopes: ['HOSTS.md'], driveMode: 'session' })
  await upsertDomain(ws, { id: 'keep', owner: 'me', roots: ['notes'], writeScopes: ['notes'], driveMode: 'session' })
  await appendHistory(ws, 'docs', 'docs/a.md', 'write')
  await appendHistory(ws, 'hosts', 'HOSTS.md', 'edit')

  const result = await mergeDomains(ws, 'keep', ['docs', 'hosts'])
  assert.equal(result.ok, true)
  assert.deepEqual(result.merged.sort(), ['docs', 'hosts'])
  assert.deepEqual(result.record.roots.sort(), ['HOSTS.md', 'docs', 'notes'].sort())
  assert.deepEqual(result.record.writeScopes.sort(), ['HOSTS.md', 'docs', 'notes'].sort())
  assert.equal(result.archivedHistory.length, 2)

  const domains = await readDomains(ws)
  assert.equal(domains.length, 1)
  assert.equal(domains[0].id, 'keep')

  const history = await fs.readFile(path.join(ws, '.dsh', 'memory', 'history', 'keep.md'), 'utf8')
  assert.match(history, /合并自 docs/)
  assert.match(history, /合并自 hosts/)
  assert.match(history, /docs\/a\.md/)
  assert.match(history, /HOSTS\.md/)

  const archive = await fs.readdir(path.join(ws, '.dsh', 'memory', 'history', 'archive'))
  assert.equal(archive.length, 2)
  const index = await fs.readFile(path.join(ws, '.dsh', 'memory', 'index.md'), 'utf8')
  assert.match(index, /\| keep \|/)
  assert.doesNotMatch(index, /\| docs \| me \|/)
})

test('merge refuses when the union would overlap a third domain', async () => {
  const ws = await workspace()
  const { mergeDomains } = await import('../lib/lifecycle.js')
  await writeDomains(ws, [
    { id: 'a', owner: 'me', roots: ['docs/a.md'], writeScopes: ['docs/a.md'], driveMode: 'session' },
    { id: 'b', owner: 'me', roots: ['docs/b.md'], writeScopes: ['docs/b.md'], driveMode: 'session' },
    { id: 'blocker', owner: 'me', roots: ['docs'], writeScopes: ['docs'], driveMode: 'session' },
  ])
  const result = await mergeDomains(ws, 'a', ['b'])
  assert.equal(result.ok, false)
  assert.ok(result.conflict.length >= 1)
  assert.equal((await readDomains(ws)).length, 3)
})

test('rename moves the id and history; remove retires without deleting documents', async () => {
  const ws = await workspace()
  const { upsertDomain, renameDomain, removeDomain } = await import('../lib/lifecycle.js')
  const { appendHistory } = await import('../lib/history.js')
  await upsertDomain(ws, { id: 'docs', owner: 'me', roots: ['docs'], writeScopes: ['docs'], driveMode: 'session' })
  await appendHistory(ws, 'docs', 'docs/a.md', 'write')

  const renamed = await renameDomain(ws, 'docs', 'knowledge')
  assert.equal(renamed.ok, true)
  assert.equal((await readDomains(ws))[0].id, 'knowledge')
  const history = await fs.readFile(path.join(ws, '.dsh', 'memory', 'history', 'knowledge.md'), 'utf8')
  assert.match(history, /docs\/a\.md/)

  const removed = await removeDomain(ws, 'knowledge')
  assert.equal(removed.ok, true)
  assert.equal((await readDomains(ws)).length, 0)
  assert.ok((await fs.stat(path.join(ws, 'docs', 'a.md'))).isFile())
})
