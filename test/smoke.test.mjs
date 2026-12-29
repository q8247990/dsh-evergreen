/** Smoke tests for dsh-evergreen's file-level behaviour. Run: node --test test/ */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { resolveWorkspaceActivation, workspaceEnabled } from '../lib/enabled.js'
import { formatHint, recordRead, takeHint } from '../lib/hint.js'
import { evaluateGate } from '../lib/gate.js'
import { rebuildIndex } from '../lib/index-gen.js'
import { applyProposal, createProposal, listProposals } from '../lib/proposals.js'
import { readDomains, writeDomains } from '../lib/store.js'

async function workspace() {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'evergreen-smoke-'))
  await fs.writeFile(path.join(ws, 'RUNBOOK.md'), '# runbook\n')
  await fs.writeFile(path.join(ws, 'AGENTS.md'), '# instructions\n')
  await fs.mkdir(path.join(ws, 'docs'))
  await fs.writeFile(path.join(ws, 'docs', 'a.md'), '# a\n')
  await fs.writeFile(path.join(ws, 'docs', 'b.md'), '# b\n')
  return ws
}

async function activate(ws, enabled = true) {
  await fs.mkdir(path.join(ws, '.dsh-evergreen'), { recursive: true })
  await fs.writeFile(
    path.join(ws, '.dsh-evergreen', 'activation.json'),
    `${JSON.stringify({ version: 1, enabled, at: '2026-12-29T00:00:00+08:00' }, null, 2)}\n`,
  )
}

const DOMAINS = [
  { name: '部署手册', paths: ['RUNBOOK.md'] },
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
    JSON.stringify([{ name: '旧领域', paths: ['RUNBOOK.md'] }]),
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
    JSON.stringify([{ name: '旧布局', paths: ['RUNBOOK.md'] }]),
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
  assert.deepEqual(evaluateGate({ ws, domains: DOMAINS, targets: ['RUNBOOK.md'] }), { allow: true })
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
  const claims = new Map([[path.join(ws, 'notes/x.md'), '已被任务 #7「改 RUNBOOK」占用（owner: 别的会话）']])
  const refused = evaluateGate({ ws, domains: DOMAINS, targets: ['notes/x.md'], claims })
  assert.equal(refused.allow, false)
  assert.match(refused.reasons[0], /任务 #7/)
})

test('open creates by name, extends the same name, and reuses full coverage', async () => {
  const ws = await workspace()
  const { openDomain } = await import('../lib/lifecycle.js')

  const first = await openDomain(ws, '部署手册', ['RUNBOOK.md'])
  assert.equal(first.created, true)
  assert.equal(first.domain.name, '部署手册')

  const extended = await openDomain(ws, '部署手册', ['docs/a.md'])
  assert.equal(extended.created, false)
  assert.deepEqual(extended.domain.paths, ['RUNBOOK.md', 'docs/a.md'])

  const covered = await openDomain(ws, '另一个名字', ['RUNBOOK.md', 'docs/a.md'])
  assert.equal(covered.created, false)
  assert.deepEqual(covered.coveredBy, ['部署手册'])

  const nearby = await openDomain(ws, '手册备查', ['RUNBOOK_BACKUP.md'])
  assert.equal(nearby.created, true)
  assert.ok(nearby.nearby.some(item => item.domain.name === '部署手册'))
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

test('dream prompt starts with the do-not-run check and never bakes the registry', async () => {
  const { dreamPrompt } = await import('../lib/dream.js')
  const ws = '/tmp/example-ws'
  const prompt = dreamPrompt(ws, false)
  assert.match(prompt, /\/tmp\/example-ws/)
  assert.match(prompt, /≤3 分钟、≤50 条目/)
  assert.match(prompt, /第 0 步：调用 evergreen_dream_check/)
  assert.match(prompt, /不要调用其它工具、不要写 dreams\.md/)
  // One Session for the whole workspace: the run is told it continues in the same place.
  assert.match(prompt, /本工作区唯一的梦会话/)
  assert.match(prompt, /evergreen_merge_domains/)
  assert.match(prompt, /evergreen_split_domain/)
  assert.match(prompt, /AGENTS\.local\.md/)
  // What is delivered is what the task stored, so a baked domain list would be a map of weeks ago.
  assert.doesNotMatch(prompt, /「文档」|「部署手册」|还没有领域/)
  assert.match(dreamPrompt(ws, true), /≤15 分钟、≤200 条目/)
})

test('dream defaults: one weekly heartbeat, activity on, one name', async () => {
  const { dreamOptions } = await import('../lib/dream.js')
  assert.deepEqual(dreamOptions({}), {
    everyHours: 168, deep: false, title: '梦', quietMinutes: 30, events: true,
  })
  assert.deepEqual(dreamOptions({ everyHours: 0, quietMinutes: -5, events: false, title: '  ' }), {
    everyHours: 1, deep: false, title: '梦', quietMinutes: 1, events: false,
  })
})

test('dream scheduling is idempotent: one task, one dedicated Session, edits keep it', async () => {
  const ws = await workspace()
  const { upsertDream } = await import('../lib/dream.js')
  const created = []
  const edits = []
  const schedule = {
    async view() {
      if (created.length === 0) return { code: 'schedule_not_found' }
      // After the first delivery the Host has turned the reserved destination into a pinned Session.
      return { id: created[0].id, updatedAt: 'v1', target: { kind: 'session', sessionId: 'session-dream' } }
    },
    async create(request) {
      created.push({ id: 'task-7', request })
      return { id: 'task-7' }
    },
    async edit(request) {
      edits.push(request)
      return { id: 'task-7' }
    },
    async run() {
      return { id: 'task-7' }
    },
  }
  const first = await upsertDream(schedule, ws, 'session-1', {
    everyHours: 24, deep: false, title: '梦', quietMinutes: 30, events: true,
  })
  assert.deepEqual(first, { taskId: 'task-7', created: true })
  // `new_once`: the first delivery creates the Session, every later one reuses it. Never a Session per run.
  assert.deepEqual(created[0].request.target, { kind: 'new_once', create: { cwd: ws } })
  assert.equal(created[0].request.title, '梦')
  const second = await upsertDream(schedule, ws, 'session-1', {
    everyHours: 6, deep: true, title: '梦', quietMinutes: 15, events: true,
  })
  assert.deepEqual(second, { taskId: 'task-7', created: false, sessionId: 'session-dream' })
  assert.equal(created.length, 1)
  assert.equal(edits.length, 1)
  // Editing the schedule must not reserve another Session: the patch carries no destination at all.
  assert.equal('target' in edits[0].patch, false)
  const stored = JSON.parse(await fs.readFile(path.join(ws, '.dsh-evergreen', 'dream.json'), 'utf8'))
  assert.equal(stored.everyHours, 6)
  assert.equal(stored.deep, true)
  assert.equal(stored.quietMinutes, 15)
  assert.equal(stored.sessionId, 'session-dream')
})

test('a legacy per-run dream task is migrated to one Session exactly once', async () => {
  const ws = await workspace()
  const { upsertDream } = await import('../lib/dream.js')
  await fs.mkdir(path.join(ws, '.dsh-evergreen'), { recursive: true })
  await fs.writeFile(
    path.join(ws, '.dsh-evergreen', 'dream.json'),
    JSON.stringify({ taskId: 'task-5', everyHours: 24, deep: false, title: '梦 · ops' }),
  )
  let target = { kind: 'new', create: { cwd: ws } }
  const edits = []
  const schedule = {
    async view() {
      return { id: 'task-5', updatedAt: 'v1', target }
    },
    async edit(request) {
      edits.push(request)
      if (request.patch.target !== undefined) target = request.patch.target
      return { id: 'task-5' }
    },
    async create() {
      throw new Error('must not create a second dream task')
    },
    async run() {
      return { id: 'task-5' }
    },
  }
  const options = { everyHours: 168, deep: false, title: '梦', quietMinutes: 30, events: true }
  const migrated = await upsertDream(schedule, ws, 'session-1', options)
  assert.deepEqual(migrated, { taskId: 'task-5', created: false })
  assert.deepEqual(edits[0].patch.target, { kind: 'new_once', create: { cwd: ws } })
  assert.equal(edits[0].patch.title, '梦')
  // An old record without the new fields still loads, and gains the defaults.
  const loaded = JSON.parse(await fs.readFile(path.join(ws, '.dsh-evergreen', 'dream.json'), 'utf8'))
  assert.equal(loaded.quietMinutes, 30)
  assert.equal(loaded.events, true)
  // The second call sees the dedicated destination already in place and leaves the Session alone.
  await upsertDream(schedule, ws, 'session-1', options)
  assert.equal(edits.length, 2)
  assert.equal('target' in edits[1].patch, false)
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
    async run() {
      return { id: 'task-9' }
    },
  }
  const result = await upsertDream(schedule, ws, 'session-1', {
    everyHours: 6, deep: false, title: '梦', quietMinutes: 30, events: true,
  })
  assert.deepEqual(result, { taskId: 'task-9', created: false })
  assert.equal(views, 2)
  assert.equal(edits, 2)
  assert.equal(creates, 0)
})

test('the work list comes from the workspace change record after the mark', async () => {
  const { dreamDue, formatDreamDue, formatWorkList } = await import('../lib/dream-due.js')
  const { beginDreamRun, finishDreamRun, readLedger } = await import('../lib/ledger.js')
  const ws = await workspace()
  await writeDomains(ws, DOMAINS)
  const changes = path.join(ws, '.dsh-evergreen', 'changes.jsonl')
  const record = (seq, patch) => JSON.stringify({
    seq, at: 1_700_000_000_000 + seq, session: 'session-1', turn: 1, path: 'docs/a.md',
    added: 1, deleted: 0, ...patch,
  })
  const write = async (lines) => await fs.writeFile(changes, `${lines.join('\n')}\n`)

  // Never consolidated: a first run is due, and every recorded change is its work list.
  await write([record(1, { diff: ['@@ -1,1 +1,2 @@', '+第一行'] }), record(2, { path: 'docs/b.md' })])
  const first = await dreamDue(ws, { includeFallback: false })
  assert.deepEqual(first.signals, ['never'])
  assert.equal(first.changes.length, 2)

  // Starting a run records the mark and counts the dream's own Session out of the work.
  const begun = await beginDreamRun(ws, 'session-dream')
  assert.deepEqual(begun.pending.map(change => change.path), ['docs/a.md', 'docs/b.md'])
  const ledger = await readLedger(ws)
  assert.equal(ledger.mark, 2)
  assert.equal(ledger.dreamSession, 'session-dream')

  // The report was written: the pending list clears and the registry mark settles.
  assert.equal(await finishDreamRun(ws), true)
  const quiet = await dreamDue(ws, { includeFallback: false })
  assert.equal(quiet.due, false)

  // New records after the mark are the next work list; the dream's own Session is still not work.
  await write([
    record(1, { diff: ['@@ -1,1 +1,2 @@', '+第一行'] }), record(2, { path: 'docs/b.md' }),
    record(3, { path: 'docs/a.md', added: 5, diff: ['@@ -1,1 +1,2 @@', '+新的一行'] }),
    record(4, { session: 'session-dream', path: 'docs/a.md' }),
  ])
  const second = await dreamDue(ws, { includeFallback: false })
  assert.deepEqual(second.signals, ['changes'])
  assert.deepEqual(second.changes.map(change => change.seq), [3])
  // The work list quotes the recorded comparison, so the run reads these files instead of the whole workspace.
  await beginDreamRun(ws, 'session-dream')
  const list = await formatWorkList(ws, second.changes)
  assert.match(list, /docs\/a\.md（\+5\/-0/)
  assert.match(list, /\+新的一行/)
  assert.match(formatDreamDue(second), /该整理/)

  // Age is the only time-based reason, and only when the caller asks for it.
  const aged = Date.now() + 8 * 86_400_000
  assert.equal((await dreamDue(ws, { includeFallback: true, now: aged })).signals.includes('fallback'), true)
  assert.equal((await dreamDue(ws, { includeFallback: false, now: aged })).signals.includes('fallback'), false)
})

test('a covered path that vanished is an advisory, never a wake', async () => {
  const { dreamDue, formatDreamDue } = await import('../lib/dream-due.js')
  const ws = await workspace()
  await writeDomains(ws, [{ name: '已搬走的领域', paths: ['no-such-file.md'] }])
  await fs.writeFile(path.join(ws, '.dsh-evergreen', 'dream-ledger.json'), JSON.stringify({
    version: 1,
    runAt: Date.now(),
    mark: 0,
    pending: [],
    registryAt: (await fs.stat(path.join(ws, '.dsh-evergreen', 'domains.json'))).mtimeMs,
  }))
  // A dream cannot make the file reappear, so this would arm a wake forever.
  const result = await dreamDue(ws, { includeFallback: false })
  assert.equal(result.due, false)
  assert.match(result.advisories.join(''), /no-such-file\.md/)
  assert.match(formatDreamDue(result), /不用整理/)
  assert.match(formatDreamDue(result), /no-such-file\.md/)
})

test('workspace-changes announcements become the durable knowledge change record', async () => {
  const { installChangeRecorder, readChanges } = await import('../lib/changes.js')
  const ws = await workspace()
  await writeDomains(ws, DOMAINS)
  let listener
  const summary = {
    turn: 2,
    cwd: ws,
    files: [
      { path: 'docs/a.md', added: 3, deleted: 1 },
      { path: 'src/app.ts', added: 9, deleted: 0 },
    ],
  }
  const service = {
    summary: () => summary,
    diff: async () => ({ kind: 'text', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-旧', '+新'] }] }),
  }
  const ctx = {
    effect(run) { return run() },
    on(_name, callback) { listener = callback; return () => {} },
    get: name => (name === 'workspaceChanges' ? service : undefined),
  }
  // Only an activated workspace is recorded — that marker is the whole scope decision now.
  const { writeActivation } = await import('../lib/activate.js')
  await writeActivation(ws, true)
  installChangeRecorder(ctx)
  // DSH stores the summary right after appending the event, so the recorder looks it up a microtask later.
  listener({ id: 'session-1', header: { cwd: ws } }, { type: 'workspace/changes', seq: 7, data: { turn: 2 } })
  let records = []
  for (let attempt = 0; attempt < 100 && records.length === 0; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
    records = await readChanges(ws)
  }
  assert.equal(records.length, 1)
  assert.equal(records[0].path, 'docs/a.md')
  assert.equal(records[0].session, 'session-1')
  assert.equal(records[0].turn, 2)
  assert.equal(records[0].seq, 1)
  assert.equal(records[0].added, 3)
  assert.deepEqual(records[0].diff, ['@@ -1,1 +1,2 @@', '-旧', '+新'])
  // Non-knowledge files never enter the record.
  assert.ok(records.every(record => record.path !== 'src/app.ts'))
})

test('activity pre-empts the heartbeat once, for pending work only', async () => {
  const { armDreamActivity, clearDreamTimers, wakeDreamForActivity } = await import('../lib/dream.js')
  const { beginDreamRun, finishDreamRun } = await import('../lib/ledger.js')
  clearDreamTimers()
  const ws = await workspace()
  const runs = []
  const far = new Date(Date.now() + 86_400_000).toISOString()
  const schedule = {
    async view() {
      return { id: 'task-1', updatedAt: 'v1', scheduledAt: far, target: { kind: 'session', sessionId: 'session-dream' } }
    },
    async edit() {
      return { id: 'task-1' }
    },
    async create() {
      return { id: 'task-1' }
    },
    async run(request) {
      runs.push(String(request.id))
      return { id: 'task-1' }
    },
  }
  const write = async (patch) => {
    await fs.mkdir(path.join(ws, '.dsh-evergreen'), { recursive: true })
    await fs.writeFile(
      path.join(ws, '.dsh-evergreen', 'dream.json'),
      JSON.stringify({
        taskId: 'task-1', everyHours: 168, deep: false, title: '梦', quietMinutes: 1, events: true,
        sessionId: 'session-dream', ...patch,
      }),
    )
  }

  // Nobody asked for a dream here: the plugin never invents one.
  assert.equal(await armDreamActivity(schedule, ws), 'off')

  // Pending work and events on → one quiet window; further writes in the same burst join it, not stack on it.
  await write({})
  assert.equal(await armDreamActivity(schedule, ws), 'armed')
  assert.equal(await armDreamActivity(schedule, ws), 'quiet')
  clearDreamTimers()

  // The dream's own writes must not wake it again.
  assert.equal(await armDreamActivity(schedule, ws, { actorSessionId: 'session-dream' }), 'off')
  // Events off keeps the old pure-periodic behaviour.
  await write({ events: false })
  assert.equal(await armDreamActivity(schedule, ws), 'off')

  // The gap since the last activity wake is durable, so a restart neither forgets it nor doubles up on it.
  await write({ lastEventWakeAt: Date.now() })
  assert.equal(await armDreamActivity(schedule, ws), 'cooldown')

  // An occurrence minutes away will deliver this work itself; pre-empting it buys nothing.
  await write({})
  const soon = {
    ...schedule,
    async view() {
      return { id: 'task-1', updatedAt: 'v1', scheduledAt: new Date(Date.now() + 5_000).toISOString() }
    },
  }
  assert.equal(await armDreamActivity(soon, ws), 'soon')

  // The wake re-decides at fire time: a burst that consolidated inside the quiet window costs nothing.
  await write({})
  const armed = JSON.parse(await fs.readFile(path.join(ws, '.dsh-evergreen', 'dream.json'), 'utf8'))
  assert.equal(await wakeDreamForActivity(schedule, ws, armed), 'woke')
  assert.deepEqual(runs, ['task-1'])
  const spent = JSON.parse(await fs.readFile(path.join(ws, '.dsh-evergreen', 'dream.json'), 'utf8'))
  assert.equal(typeof spent.lastEventWakeAt, 'number')
  assert.equal(spent.taskId, 'task-1')

  // Once a run has begun and recorded its end, an idle workspace stays idle — except that an observed write opens
  // the quiet window before the change record learns about it (the wake re-decides at fire time).
  await beginDreamRun(ws, 'session-dream')
  await finishDreamRun(ws)
  await write({})
  assert.equal(await armDreamActivity(schedule, ws), 'idle')
  clearDreamTimers()
  assert.equal(await armDreamActivity(schedule, ws, { optimistic: true }), 'armed')
  clearDreamTimers()
  assert.equal(await wakeDreamForActivity(schedule, ws, armed), 'idle')
  assert.deepEqual(runs, ['task-1'])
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
  await openDomain(ws, '手册', ['RUNBOOK.md'])
  await openDomain(ws, '备忘', ['notes'])
  await appendHistory(ws, '文档', 'docs/a.md', 'write')
  await appendHistory(ws, '手册', 'RUNBOOK.md', 'edit')

  const result = await mergeDomains(ws, '备忘', ['文档', '手册'])
  assert.equal(result.ok, true)
  assert.deepEqual(result.merged.sort(), ['手册', '文档'].sort())
  assert.deepEqual(result.record.paths.sort(), ['RUNBOOK.md', 'docs', 'notes'].sort())
  assert.equal(result.archivedHistory.length, 2)

  const domains = await readDomains(ws)
  assert.equal(domains.length, 1)
  assert.equal(domains[0].name, '备忘')

  const history = await fs.readFile(path.join(ws, '.dsh-evergreen', 'history', '备忘.md'), 'utf8')
  assert.match(history, /合并自 文档/)
  assert.match(history, /合并自 手册/)
  assert.match(history, /docs\/a\.md/)
  assert.match(history, /RUNBOOK\.md/)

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
  await openDomain(ws, '模型服务', ['RUNBOOK.md', 'docs/a.md'])
  await appendHistory(ws, '模型服务', 'RUNBOOK.md', 'write')
  await fs.writeFile(path.join(ws, 'HARDWARE.md'), '# hw\n')

  const result = await splitDomain(ws, '模型服务', [
    { name: '模型服务', paths: ['RUNBOOK.md'] },
    { name: '硬件约束', paths: ['HARDWARE.md', 'docs/a.md'] },
  ])
  assert.equal(result.ok, true)
  assert.equal(result.parts.length, 2)
  const domains = await readDomains(ws)
  assert.deepEqual(domains.map(domain => domain.name).sort(), ['硬件约束', '模型服务'].sort())

  const archive = await fs.readdir(path.join(ws, '.dsh-evergreen', 'history', 'archive'))
  assert.ok(archive.some(file => file.includes('split')))
  const history = await fs.readFile(path.join(ws, '.dsh-evergreen', 'history', '硬件约束.md'), 'utf8')
  assert.match(history, /从「模型服务」拆出/)
  assert.equal(await fs.readFile(path.join(ws, 'docs', 'a.md'), 'utf8'), '# a\n')
  const overlayText = await fs.readFile(path.join(ws, 'AGENTS.local.md'), 'utf8')
  assert.match(overlayText, /硬件约束/)
})

test('split refuses to drop old paths, reuse a taken name, or add a far path', async () => {
  const ws = await workspace()
  const { openDomain, splitDomain } = await import('../lib/lifecycle.js')
  await openDomain(ws, '模型服务', ['RUNBOOK.md', 'docs/a.md'])
  await openDomain(ws, '别的领域', ['docs/b.md'])

  const dropped = await splitDomain(ws, '模型服务', [
    { name: '模型服务', paths: ['RUNBOOK.md'] },
    { name: '硬件约束', paths: ['docs/b.md'] },
  ])
  assert.equal(dropped.ok, false)
  assert.match(dropped.error, /旧路径 docs\/a\.md 没有分到任何部分/)

  const duplicate = await splitDomain(ws, '模型服务', [
    { name: '模型服务', paths: ['RUNBOOK.md', 'docs/a.md'] },
    { name: '重复', paths: ['docs/a.md'] },
  ])
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.error, /同时分给/)

  const ok = await splitDomain(ws, '模型服务', [
    { name: '模型服务', paths: ['RUNBOOK.md'] },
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
  assert.match(text, /「部署手册」RUNBOOK\.md（1 篇）/)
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
  assert.equal(historyLabel('存储与访问'), '存储与访问')
  assert.match(historyLabel('a/b:c'), /^a-b-c-[0-9a-f]{6}$/)
})

test('the legacy lists still resolve their old policy (the one-time import is all that reads them)', () => {
  assert.equal(workspaceEnabled('/home/me/ops', { enabled: ['*'], disabled: [] }), true)
  assert.equal(workspaceEnabled('/home/me/ops', { enabled: [], disabled: [] }), false)
  assert.equal(workspaceEnabled('/home/me/ops', { enabled: ['/home/me/ops'], disabled: [] }), true)
  assert.equal(workspaceEnabled('/home/me/ops', { enabled: ['/home/me/ops2'], disabled: [] }), false)
  // Explicit disable wins over enable, including the wildcard.
  assert.equal(workspaceEnabled('/home/me/ops', {
    enabled: ['/home/me/ops'],
    disabled: ['/home/me/ops'],
  }), false)
  assert.equal(workspaceEnabled('/home/me/ops', {
    enabled: ['*'],
    disabled: ['/home/me/ops'],
  }), false)
  // Path spelling is resolved, so a trailing slash or a relative segment still matches.
  assert.equal(workspaceEnabled('/home/me/ops/', {
    enabled: ['/home/me/./ops'],
    disabled: [],
  }), true)
  // `~` expands to the current user's home directory in either list.
  assert.equal(workspaceEnabled(path.join(os.homedir(), 'ops'), {
    enabled: ['~/ops'],
    disabled: [],
  }), true)

  // The deprecated key keeps its old meaning; the new key is authoritative when both exist.
  assert.deepEqual(resolveWorkspaceActivation({}), { enabled: ['*'], disabled: [] })
  assert.deepEqual(resolveWorkspaceActivation({ workspaces: [] }), { enabled: ['*'], disabled: [] })
  assert.deepEqual(resolveWorkspaceActivation({ workspaces: ['~/ops'] }), { enabled: ['~/ops'], disabled: [] })
  assert.deepEqual(
    resolveWorkspaceActivation({ workspaces: ['~/ops'], enabledWorkspaces: [] }),
    { enabled: [], disabled: [] },
  )
  assert.deepEqual(
    resolveWorkspaceActivation({ enabledWorkspaces: ['*'], disabledWorkspaces: ['~/scratch'] }),
    { enabled: ['*'], disabled: ['~/scratch'] },
  )
})

/** Each of these owns a fresh tmpdir, but the marker cache and the import ledger are process-wide. */
async function scopeModule(legacy) {
  const scope = await import('../lib/activate.js')
  scope.clearActivationCache()
  scope.setLegacyActivation(legacy)
  return scope
}

test('an omitted or empty list is not a scope policy (only a real list blocks the import)', async () => {
  // Schemastery hands `apply()` an object where omitted arrays have become []: reading that as
  // "no workspaces" would make every upgrading install go dark.
  const { legacyScopePolicy } = await import('../lib/activate.js')
  assert.equal(legacyScopePolicy({}), undefined)
  assert.equal(legacyScopePolicy({ enabledWorkspaces: [], disabledWorkspaces: [], workspaces: [] }), undefined)
  assert.equal(legacyScopePolicy(undefined), undefined)
  // A real allowlist is honoured, and the old key keeps its meaning.
  assert.deepEqual(legacyScopePolicy({ enabledWorkspaces: ['/y'] }), { enabled: ['/y'], disabled: [] })
  assert.deepEqual(legacyScopePolicy({ workspaces: ['/y'] }), { enabled: ['/y'], disabled: [] })
  // A disable list on its own keeps the old all-on default, minus what it names.
  assert.deepEqual(legacyScopePolicy({ disabledWorkspaces: ['/x'] }), { enabled: ['*'], disabled: ['/x'] })
})

test('activation: the marker is the only fact, and deactivating keeps every file', async () => {
  const scope = await scopeModule(undefined)
  const { isWorkspaceEnabled } = await import('../lib/enabled.js')
  const ws = await workspace()

  assert.equal(isWorkspaceEnabled(ws), false)
  await scope.writeActivation(ws, true)
  assert.equal(isWorkspaceEnabled(ws), true)
  assert.equal((await fs.readFile(path.join(ws, '.dsh-evergreen', scope.ACTIVATION_FILE), 'utf8'))
    .includes('"enabled": true'), true)

  await scope.writeActivation(ws, false, '第三方仓库，别写脏')
  assert.equal(isWorkspaceEnabled(ws), false)
  const record = scope.readActivation(ws)
  assert.equal(record.enabled, false)
  assert.equal(record.note, '第三方仓库，别写脏')
  // Nothing was deleted: the documents and the registry are exactly where they were.
  assert.match(await fs.readFile(path.join(ws, 'RUNBOOK.md'), 'utf8'), /runbook/)
  await assert.rejects(fs.readFile(path.join(ws, '.dsh-evergreen', 'dreams.md')))

  // Deactivating somewhere that never had our directory does not create one.
  const fresh = await workspace()
  await scope.writeActivation(fresh, false)
  await assert.rejects(fs.stat(path.join(fresh, '.dsh-evergreen')), /ENOENT/)
})

test('the one-time import keeps a workspace that was in use, and leaves a shared one to opt in', async () => {
  const { OVERLAY_MARKER } = await import('../lib/index-gen.js')
  const { isWorkspaceEnabled } = await import('../lib/enabled.js')

  // (a) It was really running here: our generated overlay sits at the root.
  let scope = await scopeModule(undefined)
  const used = await workspace()
  await writeDomains(used, DOMAINS)
  await fs.writeFile(path.join(used, 'AGENTS.local.md'), `${OVERLAY_MARKER}\n# Workspace areas (generated)\n`)
  assert.equal(isWorkspaceEnabled(used), true)
  const imported = JSON.parse(await fs.readFile(path.join(used, '.dsh-evergreen', scope.ACTIVATION_FILE), 'utf8'))
  assert.equal(imported.enabled, true)
  assert.equal(imported.note, scope.MIGRATION_NOTE)

  // (b) Knowledge alone — a clone, or docs committed without the marker — is not evidence of use.
  scope = await scopeModule(undefined)
  const shared = await workspace()
  await writeDomains(shared, DOMAINS)
  assert.equal(isWorkspaceEnabled(shared), false)
  await assert.rejects(fs.readFile(path.join(shared, '.dsh-evergreen', scope.ACTIVATION_FILE)))

  // (c) The old profile's allowlist did not include it, so it stays inert and no marker is invented.
  scope = await scopeModule(resolveWorkspaceActivation({ enabledWorkspaces: ['/somewhere/else'] }))
  const off = await workspace()
  await writeDomains(off, DOMAINS)
  await fs.writeFile(path.join(off, '.dsh-evergreen', 'dream.json'), '{}\n')
  assert.equal(isWorkspaceEnabled(off), false)
  await assert.rejects(fs.readFile(path.join(off, '.dsh-evergreen', scope.ACTIVATION_FILE)))

  // ...and the same workspace *is* imported when the old policy named it.
  scope = await scopeModule(resolveWorkspaceActivation({ enabledWorkspaces: [off] }))
  assert.equal(isWorkspaceEnabled(off), true)

  await scopeModule(undefined)
})

test('deactivating pauses the dream task and reactivating resumes it', async () => {
  const { setDreamTaskActive } = await import('../lib/dream.js')
  const ws = await workspace()
  await fs.mkdir(path.join(ws, '.dsh-evergreen'), { recursive: true })
  await fs.writeFile(path.join(ws, '.dsh-evergreen', 'dream.json'),
    `${JSON.stringify({ taskId: 'task-1', title: '梦', everyHours: 168, deep: false, quietMinutes: 30, events: true }, null, 2)}\n`)
  // A stateful stub: the point is that pause then resume really flips it, and that a task already
  // in the wanted state is not rewritten.
  const calls = []
  const task = { id: 'task-1', updatedAt: 'rev-1', status: 'active', scheduledAt: '2026-12-31T07:00:00.000Z' }
  const ctx = {
    schedule: {
      view: async () => ({ ...task }),
      edit: async (request) => {
        calls.push(request)
        task.status = request.patch.active === true ? 'active' : 'paused'
        task.updatedAt = `rev-${String(calls.length + 1)}`
        return { id: task.id }
      },
      create: async () => ({ id: 'unused' }),
      run: async () => ({}),
    },
  }
  assert.match(await setDreamTaskActive(ctx, ws, false), /已暂停/)
  assert.deepEqual(calls[0].patch, { active: false })
  assert.equal(calls[0].expectedUpdatedAt, 'rev-1')
  assert.match(await setDreamTaskActive(ctx, ws, true), /已恢复/)
  assert.deepEqual(calls[1].patch, { active: true })
  assert.equal(calls[0].id, 'task-1')
  // Already in the wanted state: nothing is written.
  assert.match(await setDreamTaskActive(ctx, ws, true), /本来就没停/)
  assert.equal(calls.length, 2)
  const bare = await workspace()
  assert.match(await setDreamTaskActive(ctx, bare, false), /没排整理任务/)
  assert.equal(calls.length, 2)
})

test('a workspace that cannot hold the marker cannot be activated, and nothing is written elsewhere', async () => {
  const scope = await scopeModule(undefined)
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'evergreen-readonly-'))
  const ws = path.join(parent, 'repo')
  await fs.mkdir(ws)
  await fs.chmod(ws, 0o500) // no create permission: `.dsh-evergreen/` cannot be made
  try {
    await assert.rejects(scope.writeActivation(ws, true))
    await assert.rejects(fs.stat(path.join(ws, '.dsh-evergreen')), /ENOENT/)
  } finally {
    await fs.chmod(ws, 0o700)
    await fs.rm(parent, { recursive: true, force: true })
  }
})

test('the host sees two resident tools and nothing else until a workspace is activated', async () => {
  const scope = await scopeModule(undefined)
  const plugin = await import('../lib/index.js')
  // DSH 0.3 gates tools with an AgentToolRegistry: the plugin includes it and, per Agent,
  // sets the visible names. The stub hands back the real registry and one live Agent so
  // revalidate() and the agent/created listener can do their work.
  const resident = []
  const ws = await workspace()
  const agent = { session: { header: { cwd: ws } } }
  const liveAgents = [agent]
  const listeners = {}
  let gate = null
  const ctx = {
    effect: (run) => run(),
    tools: {
      register: (tool) => { resident.push(tool) },
      include: (registry) => { gate = registry },
    },
    agents: { list: () => liveAgents },
    inject: () => {},
    on: (event, fn) => {
      (listeners[event] ??= []).push(fn)
      return () => {}
    },
  }
  plugin.apply(ctx, {})

  assert.deepEqual(resident.map(item => item.name).sort(), ['evergreen_activate', 'evergreen_status'])
  const all = () => gate.getAll().map(item => item.name)
  assert.ok(all().includes('evergreen_open_domain'))
  assert.ok(all().every(name => name.startsWith('evergreen_')))

  const exec = { agent }
  const call = (name, args = {}) => {
    const tool = resident.find(item => item.name === name) ?? gate.getAll().find(item => item.name === name)
    return tool.execute(args, exec)
  }
  const visible = (name) => gate.getAll(agent).some(item => item.name === name)

  // Unactivated: the gated tools are not offered at all, and status says so plainly.
  assert.equal(visible('evergreen_open_domain'), false)
  assert.match(await call('evergreen_status'), /还没接入/)

  // Knowledge that arrived from elsewhere is named, never reported as empty.
  await writeDomains(ws, DOMAINS)
  assert.match(await call('evergreen_status'), /已经有这个插件的知识/)
  assert.match(await call('evergreen_status'), /领域 2 个/)

  // One call activates: the marker exists, the rest becomes visible, and the next step is taught.
  const activated = await call('evergreen_activate', { enabled: true })
  assert.match(activated, /已接入本工作区/)
  assert.match(activated, /现在还没有领域|都在，清单也重新生成了/)
  assert.equal(scope.readActivation(ws).enabled, true)
  assert.equal(visible('evergreen_open_domain'), true)
  // An Agent created after the activation earns the same set through agent/created.
  const lateAgent = { session: { header: { cwd: ws } } }
  liveAgents.push(lateAgent)
  for (const fn of listeners['agent/created'] ?? []) await fn({ agent: lateAgent })
  assert.ok(gate.getAll(lateAgent).some(item => item.name === 'evergreen_open_domain'))
  // The dream and teams tools live behind `ctx.inject`, so this stub never sees them registered.
  assert.equal(all().includes('evergreen_dream'), false)

  // With areas on disk, activating rebuilds the generated list rather than leaving it stale.
  await call('evergreen_activate', { enabled: false, note: '第三方仓库，别写脏' })
  assert.match(await call('evergreen_status'), /已停用/)
  assert.match(await call('evergreen_status'), /第三方仓库，别写脏/)
  assert.equal(visible('evergreen_open_domain'), false)
  assert.equal(gate.getAll(lateAgent).some(item => item.name === 'evergreen_open_domain'), false)
  await call('evergreen_activate', { enabled: true })
  const overlay = await fs.readFile(path.join(ws, 'AGENTS.local.md'), 'utf8')
  assert.match(overlay, /「文档」docs（\d+ 篇）/)
  assert.match(overlay, /「部署手册」RUNBOOK.md/)
  assert.match(await call('evergreen_status'), /已接入/)

  await scopeModule(undefined)
})

test('deactivating takes back the generated overlay and never touches one you wrote', async () => {
  const scope = await scopeModule(undefined)
  const { OVERLAY_MARKER } = await import('../lib/index-gen.js')
  const ws = await workspace()
  const generated = `${OVERLAY_MARKER}\n# Workspace areas (generated)\n- 「文档」docs（1 篇）\n`
  await fs.writeFile(path.join(ws, 'AGENTS.local.md'), generated)

  assert.match(await scope.parkOverlay(ws), /已把生成的 AGENTS.local.md/)
  await assert.rejects(fs.readFile(path.join(ws, 'AGENTS.local.md')), /ENOENT/)
  assert.ok((await fs.readFile(path.join(ws, '.dsh-evergreen', scope.PARKED_OVERLAY), 'utf8'))
    .startsWith(OVERLAY_MARKER))

  assert.match(await scope.restoreOverlay(ws), /已放回 AGENTS.local.md/)
  assert.ok((await fs.readFile(path.join(ws, 'AGENTS.local.md'), 'utf8')).startsWith(OVERLAY_MARKER))

  // A hand-written overlay is left exactly where it is, in both directions.
  await fs.writeFile(path.join(ws, 'AGENTS.local.md'), '# mine\n')
  assert.match(await scope.parkOverlay(ws), /没动它/)
  assert.match(await fs.readFile(path.join(ws, 'AGENTS.local.md'), 'utf8'), /^# mine/)
  // Restoring with nothing parked says nothing at all.
  await scopeModule(undefined)
  const quiet = await workspace()
  assert.equal(await scope.restoreOverlay(quiet), undefined)
})

test('DSH 0.4 workspace identity, state root, and effective working directory stay separate', async () => {
  const main = await workspace()
  const sub = path.join(main, 'sub')
  await fs.mkdir(sub)
  const { stateRootOf, workingDirectoryOf, workspaceIdOf, ensureWorkspaceMembership, isLocalExecution } =
    await import('../lib/workspace.js')

  let attached
  const registry = {
    resolveBySession: (id) => (id === 'session-1' ? { id: 'workspace-1', defaultEnvironmentId: 'env-1' } : undefined),
    environments: { mainDirectory: (id) => (id === 'env-1' ? main : undefined) },
    findByMainDirectory: async (directory) => (directory === main ? [{ id: 'workspace-1', defaultEnvironmentId: 'env-1' }] : []),
    get: () => ({ id: 'workspace-1', attachSession: async (id) => { attached = id } }),
  }
  const ctx = {
    get: (name) => {
      if (name === 'workspaceRegistry') return registry
      if (name === 'workingDirectory') return { get: () => sub }
      return undefined
    },
  }
  const subject = { agent: { session: { header: { id: 'session-1', cwd: sub } } } }

  assert.equal(stateRootOf(ctx, subject), main)
  assert.equal(workingDirectoryOf(ctx, subject), sub)
  assert.equal(isLocalExecution(ctx, subject), true)
  assert.equal(await workspaceIdOf(ctx, subject, main), 'workspace-1')
  await ensureWorkspaceMembership(ctx, 'workspace-1', 'session-2')
  assert.equal(attached, 'session-2')

  // A legacy Session that kept its state in the original subdirectory is moved once to the
  // workspace's main directory, so every Session in the workspace shares the same state.
  await fs.mkdir(path.join(sub, '.dsh-evergreen'), { recursive: true })
  assert.equal(stateRootOf(ctx, subject), main)
  assert.ok((await fs.stat(path.join(main, '.dsh-evergreen'))).isDirectory())
  await assert.rejects(fs.stat(path.join(sub, '.dsh-evergreen')))
  // Without the optional services the original project directory is still the fallback.
  assert.equal(stateRootOf({ get: () => undefined }, { agent: { session: { header: { cwd: sub } } } }), sub)

  // A remote execution host has its own working directory and is not governed by the local gate.
  const remote = {
    get: (name) => (name === 'workingDirectory'
      ? { get: () => sub, host: () => ({ id: 'remote', cwd: '/remote/work' }) }
      : undefined),
  }
  assert.equal(workingDirectoryOf(remote, subject), '/remote/work')
  assert.equal(isLocalExecution(remote, subject), false)
})

test('DSH 0.4 dream targets use workspaceId, and a legacy cwd target is rewritten', async () => {
  const ws = await workspace()
  const { upsertDream } = await import('../lib/dream.js')
  const options = { everyHours: 168, deep: false, title: '梦', quietMinutes: 30, events: true }

  const created = []
  const schedule = {
    async view() { return { code: 'schedule_not_found' } },
    async create(request) { created.push(request); return { id: 'task-8' } },
    async edit() { return { id: 'task-8' } },
    async run() { return {} },
  }
  await upsertDream(schedule, ws, 'session-1', options, undefined, 'workspace-1')
  assert.deepEqual(created[0].target, { kind: 'new_once', create: { workspaceId: 'workspace-1' } })

  await fs.writeFile(
    path.join(ws, '.dsh-evergreen', 'dream.json'),
    `${JSON.stringify({ taskId: 'task-9', everyHours: 168, deep: false, title: '梦' })}\n`,
  )
  const edits = []
  const legacy = {
    async view() {
      return { id: 'task-9', updatedAt: 'v1', target: { kind: 'new_once', create: { cwd: ws } } }
    },
    async edit(request) { edits.push(request); return { id: 'task-9' } },
    async create() { throw new Error('must not create a second task') },
    async run() { return {} },
  }
  await upsertDream(legacy, ws, 'session-1', options, undefined, 'workspace-1')
  assert.deepEqual(edits[0].patch.target, { kind: 'new_once', create: { workspaceId: 'workspace-1' } })
})

test('str_replace_editor is recognized, and relative targets use the effective working directory', async () => {
  const { writeIntentOf, evaluateGate } = await import('../lib/gate.js')
  const ws = await workspace()
  const sub = path.join(ws, 'sub')
  await fs.mkdir(sub)
  await fs.writeFile(path.join(sub, 'a.md'), '# a\n')

  assert.equal(writeIntentOf('str_replace_editor', { command: 'view', path: 'sub/a.md' }), undefined)
  const intent = writeIntentOf('str_replace_editor', {
    command: 'str_replace', path: 'a.md', old_str: 'x', new_str: 'y',
  })
  assert.deepEqual(intent.targets, ['a.md'])
  assert.deepEqual(evaluateGate({
    ws, base: sub, domains: [{ name: 'sub', paths: ['sub'] }], targets: ['a.md'],
  }), { allow: true })
  assert.equal(evaluateGate({ ws, base: sub, domains: [], targets: ['a.md'] }).allow, false)
})

test('proposal replay refuses stale or ambiguous targets and replays str_replace_editor', async () => {
  const ws = await workspace()
  const { createProposal, applyProposal } = await import('../lib/proposals.js')

  const stale = await createProposal(ws, {
    tool: 'write', target: 'new.md', reason: 'test', args: { content: 'one' },
  })
  await fs.writeFile(path.join(ws, 'new.md'), 'changed elsewhere\n')
  const staleResult = await applyProposal(ws, stale.id)
  assert.equal(staleResult.ok, false)
  assert.match(staleResult.error, /已变化/)

  await fs.writeFile(path.join(ws, 'dup.md'), 'a\na\n')
  const ambiguous = await createProposal(ws, {
    tool: 'edit', target: 'dup.md', reason: 'test',
    args: { file_path: 'dup.md', old_string: 'a', new_string: 'b' },
  })
  const ambiguousResult = await applyProposal(ws, ambiguous.id)
  assert.equal(ambiguousResult.ok, false)
  assert.match(ambiguousResult.error, /唯一匹配|不是唯一/)

  const created = await createProposal(ws, {
    tool: 'str_replace_editor', target: 'editor.md', reason: 'test',
    args: { command: 'create', path: 'editor.md', file_text: 'hello\n' },
  })
  const createdResult = await applyProposal(ws, created.id)
  assert.equal(createdResult.ok, true)
  assert.equal(await fs.readFile(path.join(ws, 'editor.md'), 'utf8'), 'hello\n')

  const inserted = await createProposal(ws, {
    tool: 'str_replace_editor', target: 'editor.md', reason: 'test',
    args: { command: 'insert', path: 'editor.md', insert_line: 1, new_str: 'world' },
  })
  assert.equal((await applyProposal(ws, inserted.id)).ok, true)
  assert.equal(await fs.readFile(path.join(ws, 'editor.md'), 'utf8'), 'hello\nworld\n')
})

test('gated tools registered after mount reach already-live Agents', async () => {
  const ws = await workspace()
  await activate(ws)
  const { createGatedTools } = await import('../lib/gated.js')
  const agent = { session: { header: { cwd: ws } } }
  let gate
  const listeners = {}
  const ctx = {
    effect: (run) => run(),
    tools: { include: (registry) => { gate = registry; return () => {} } },
    agents: { list: () => [agent] },
    on: (event, fn) => { (listeners[event] ??= []).push(fn); return () => {} },
    get: () => undefined,
  }
  const gated = createGatedTools(ctx)
  const make = (name) => defineTool({
    name,
    description: name,
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async () => 'ok',
  })
  gated.register(make('evergreen_first'))
  gated.mount()
  assert.ok(gate.getAll(agent).some(tool => tool.name === 'evergreen_first'))
  gated.register(make('evergreen_late'))
  assert.ok(gate.getAll(agent).some(tool => tool.name === 'evergreen_late'))
})

test('an unknown fs-mutating tool becomes a proposal through fs/write-intent', async () => {
  const ws = await workspace()
  await activate(ws)
  const listeners = {}
  const ctx = {
    effect: (run) => run(),
    on: (event, fn) => { (listeners[event] ??= []).push(fn); return () => {} },
    get: () => undefined,
  }
  const { installHooks } = await import('../lib/hooks.js')
  installHooks(ctx, { hintEnabled: false, gateEnabled: true, historyEnabled: false })
  const listener = listeners['fs/write-intent']?.[0]
  assert.equal(typeof listener, 'function')
  const abs = path.join(ws, 'future.md')
  const actor = {
    name: 'future_editor',
    arguments: { path: 'future.md' },
    agent: { session: { header: { id: 'session-1', cwd: ws } } },
    signal: new AbortController().signal,
  }
  let nextCalls = 0
  await assert.rejects(
    listener({ targetKey: abs, displayPath: abs }, actor, async () => { nextCalls += 1; return undefined }),
    /已保存为提案/,
  )
  assert.equal(nextCalls, 0)
  const { listProposals } = await import('../lib/proposals.js')
  const proposals = await listProposals(ws)
  assert.equal(proposals.length, 1)
  assert.equal(proposals[0].tool, 'future_editor')
})
