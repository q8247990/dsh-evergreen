/**
 * Workspace activation: the single marker that decides where this plugin acts.
 *
 * Design record: `docs/SCOPE.md`. Two rules hold everything together:
 *
 * 1. **The scope belongs to the repository, not the profile.** `.dsh-evergreen/activation.json`
 *    is the only fact: no marker = unactivated (only the two resident tools exist there),
 *    `enabled: true` = full behaviour, `enabled: false` = inert with every file kept.
 * 2. **An upgrade must never silence a workspace that was already in use.** That is what the
 *    one-time import below is for: it runs per workspace, lazily, on the first read, and only
 *    where there is local evidence the plugin was really working there.
 *
 * Reads are synchronous because a tool's `when` condition is synchronous: one `stat` per call,
 * with the parsed record cached against the file's mtime+size, so toggling needs no invalidation
 * hook beyond dropping our own entry after a write.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { memoryDir } from './paths.js'
import { atomicWrite } from './store.js'
import { OVERLAY_MARKER } from './index-gen.js'
import { localIso } from './time.js'
import type { WorkspaceActivation } from './types.js'

/** The marker file inside `.dsh-evergreen/`. */
export const ACTIVATION_FILE = 'activation.json'
/** Where the generated overlay is parked while a workspace is deactivated. */
export const PARKED_OVERLAY = 'AGENTS.local.md.disabled'
/** Written by the one-time import so a person can tell why a marker appeared. */
export const MIGRATION_NOTE = '从旧版配置自动迁移（这里本来就在生效）'

/** `enabled` is the whole decision; `at`/`note` are for the human reading the file. */
export interface ActivationRecord {
  /** State-file format version. Files written before this field existed are read as version 1. */
  version?: 1
  enabled: boolean
  at: string
  note?: string
}

interface CacheEntry {
  stamp: string
  record: ActivationRecord | undefined
}

const cache = new Map<string, CacheEntry>()
/** One import attempt per workspace per process, and its result if the write could not land. */
const imported = new Map<string, ActivationRecord | undefined>()
/** The profile's legacy lists, kept only to answer "was this workspace enabled before the upgrade?". */
let legacyActivation: WorkspaceActivation | undefined

function expandHome(entry: string): string {
  if (entry === '~') return process.env.HOME ?? entry
  if (entry.startsWith('~/')) return path.join(process.env.HOME ?? '', entry.slice(2))
  return entry
}

function matches(entry: string, target: string): boolean {
  return entry === '*' || path.resolve(expandHome(entry)) === target
}

/**
 * Turn the legacy configured keys into one explicit policy. Deprecated: only the import below
 * reads it. `enabledWorkspaces` is authoritative when present (`[]` = none, `['*']` = all); the
 * old `workspaces` key keeps its meaning; with neither key the historical default was all-on.
 */
export function resolveWorkspaceActivation(config: {
  enabledWorkspaces?: string[]
  disabledWorkspaces?: string[]
  workspaces?: string[]
}): WorkspaceActivation {
  const enabled = config.enabledWorkspaces !== undefined
    ? config.enabledWorkspaces
    : config.workspaces !== undefined
      ? (config.workspaces.length === 0 ? ['*'] : config.workspaces)
      : ['*']
  return { enabled: [...enabled], disabled: [...(config.disabledWorkspaces ?? [])] }
}

/** Whether one workspace was active under the legacy policy. */
export function workspaceEnabled(workspace: string, activation: WorkspaceActivation): boolean {
  const target = path.resolve(workspace)
  if (activation.disabled.some((entry) => matches(entry, target))) return false
  return activation.enabled.some((entry) => matches(entry, target))
}

/** Hand the legacy lists to the import. Called once from `apply`; pass nothing to disable the import. */
export function setLegacyActivation(activation: WorkspaceActivation | undefined): void {
  legacyActivation = activation
  imported.clear()
  cache.clear()
}

/**
 * The one decision the deprecated keys still get to make: **was there a scope policy at all?**
 *
 * Schemastery materialises an omitted array as `[]`, so "absent" is not detectable with
 * `!== undefined` — and reading `{}` as "the profile said: no workspaces" would leave every
 * upgrading installation dark, which is the one thing the import exists to prevent. An empty list
 * is therefore treated as no policy; the rare person who wrote `enabledWorkspaces: []` on purpose
 * finds workspaces with local state activated, and says one sentence to stop them.
 */
export function legacyScopePolicy(config: {
  enabledWorkspaces?: string[]
  disabledWorkspaces?: string[]
  workspaces?: string[]
} = {}): WorkspaceActivation | undefined {
  const listed = (value: unknown): string[] => (Array.isArray(value) ? value.filter(item => typeof item === 'string') : [])
  const enabled = listed(config.enabledWorkspaces)
  const disabled = listed(config.disabledWorkspaces)
  const legacyList = listed(config.workspaces)
  if (enabled.length === 0 && disabled.length === 0 && legacyList.length === 0) return undefined
  return resolveWorkspaceActivation({
    ...(enabled.length > 0 ? { enabledWorkspaces: enabled } : {}),
    ...(disabled.length > 0 ? { disabledWorkspaces: disabled } : {}),
    ...(legacyList.length > 0 ? { workspaces: legacyList } : {}),
  })
}

function markerPath(ws: string): string {
  return path.join(memoryDir(ws), ACTIVATION_FILE)
}

function stampOf(file: string): string | undefined {
  try {
    const stat = statSync(file)
    return `${String(stat.mtimeMs)}:${String(stat.size)}`
  } catch {
    return undefined
  }
}

function parseRecord(raw: string): ActivationRecord | undefined {
  try {
    const value = JSON.parse(raw) as Partial<ActivationRecord>
    if (typeof value?.enabled !== 'boolean') return undefined
    return {
      version: 1,
      enabled: value.enabled,
      at: typeof value.at === 'string' ? value.at : '',
      ...(typeof value.note === 'string' && value.note.trim().length > 0 ? { note: value.note.trim() } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Did the plugin actually run here before activation existed? A committed `docs/` folder alone is
 * not evidence — that is a project being shared, and it should be opted into. A generated overlay,
 * a dream task, or a change record are.
 */
function hasLocalUse(ws: string): boolean {
  const memory = memoryDir(ws)
  if (existsSync(path.join(memory, 'dream.json'))) return true
  if (existsSync(path.join(memory, 'changes.jsonl'))) return true
  if (existsSync(path.join(memory, PARKED_OVERLAY))) return true
  try {
    return readFileSync(path.join(ws, 'AGENTS.local.md'), 'utf8').startsWith(OVERLAY_MARKER)
  } catch {
    return false
  }
}

/**
 * The one-time import: a workspace the old policy enabled **and** that shows local use becomes
 * activated with a note saying so. Anything else gets no marker — an unactivated workspace is the
 * new default, and one sentence changes it.
 */
function importLegacy(ws: string): ActivationRecord | undefined {
  if (imported.has(ws)) return imported.get(ws)
  let decision: ActivationRecord | undefined
  try {
    // No recorded policy means the caller never had the keys: 0.2.0 enabled every workspace.
    const wasEnabled = legacyActivation === undefined || workspaceEnabled(ws, legacyActivation)
    if (wasEnabled && hasLocalUse(ws)) {
      decision = { enabled: true, at: localIso(), note: MIGRATION_NOTE }
      try {
        const file = markerPath(ws)
        fs.mkdir(path.dirname(file), { recursive: true }).catch(() => {})
        atomicWriteSync(file, `${JSON.stringify(decision, null, 2)}\n`)
      } catch {
        // Read-only or a racing removal: keep the decision for this process and try again next time.
      }
    }
  } catch {
    decision = undefined
  }
  imported.set(ws, decision)
  return decision
}

function atomicWriteSync(file: string, data: string): void {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, data, 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      // The temp file never landed.
    }
    throw error
  }
}

/** The marker as it stands, or `undefined` when the workspace is not activated. */
export function readActivation(workspace: string): ActivationRecord | undefined {
  const ws = path.resolve(workspace)
  const file = markerPath(ws)
  const stamp = stampOf(file)
  if (stamp === undefined) return importLegacy(ws)
  const hit = cache.get(ws)
  if (hit && hit.stamp === stamp) return hit.record
  let record: ActivationRecord | undefined
  try {
    record = parseRecord(readFileSync(file, 'utf8'))
  } catch {
    record = undefined
  }
  cache.set(ws, { stamp, record })
  return record
}

/** Whether this plugin acts in `workspace` right now. */
export function activationEnabled(workspace: string): boolean {
  return readActivation(workspace)?.enabled === true
}

/** Forget every cached marker (tests, and after the profile's legacy keys change). */
export function clearActivationCache(): void {
  cache.clear()
  imported.clear()
}

/**
 * The dream scope hands over its pause/resume, because it is the only place holding a Schedule
 * service. Without it an activation still lands — the task simply stays as it was.
 */
type DreamToggle = (ws: string, active: boolean) => Promise<string>
let dreamToggle: DreamToggle | undefined

export function setDreamToggle(next: DreamToggle | undefined): void {
  dreamToggle = next
}

/** Pause (`active: false`) or resume this workspace's tidy-up task; undefined when there is no way to. */
export async function toggleDreamTask(ws: string, active: boolean): Promise<string | undefined> {
  if (!dreamToggle) return undefined
  try {
    return await dreamToggle(ws, active)
  } catch (error) {
    return `整理任务没能动（${(error as Error).message}），保持原样。`
  }
}

/** Write the marker. Throws when it cannot be written — there is no second place to put it. */
export async function writeActivation(
  workspace: string,
  enabled: boolean,
  note?: string,
): Promise<{ record: ActivationRecord; landed: boolean }> {
  const ws = path.resolve(workspace)
  const record: ActivationRecord = {
    version: 1,
    enabled,
    at: localIso(),
    ...(typeof note === 'string' && note.trim().length > 0 ? { note: note.trim() } : {}),
  }
  const file = markerPath(ws)
  if (!enabled && !existsSync(path.dirname(file))) {
    // Deactivating a workspace that never had our directory: there is nothing to remember,
    // and creating one would contradict "unactivated means nothing written".
    return { record, landed: false }
  }
  await atomicWrite(file, `${JSON.stringify(record, null, 2)}\n`)
  cache.delete(ws)
  imported.delete(ws)
  return { record, landed: true }
}

/**
 * Take the generated overlay out of the workspace root while deactivated, so a stopped workspace
 * really stops being influenced. A hand-written `AGENTS.local.md` is never touched.
 */
export async function parkOverlay(workspace: string): Promise<string> {
  const ws = path.resolve(workspace)
  const file = path.join(ws, 'AGENTS.local.md')
  const parked = path.join(memoryDir(ws), PARKED_OVERLAY)
  let content: string
  try {
    content = await fs.readFile(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return '这里没有生成的 AGENTS.local.md，无需收回。'
    return `没能读取 AGENTS.local.md（${code ?? 'unknown'}），原样留下了。`
  }
  if (!content.startsWith(OVERLAY_MARKER)) {
    return 'AGENTS.local.md 不是你写的就是插件生成的：没动它。'
  }
  try {
    await fs.mkdir(path.dirname(parked), { recursive: true })
    await fs.rename(file, parked)
  } catch (error) {
    return `收回 AGENTS.local.md 失败（${(error as Error).message}），它还在原位。`
  }
  return `已把生成的 AGENTS.local.md 收到 .dsh-evergreen/${PARKED_OVERLAY}，接回来时放回。`
}

/**
 * Put the parked overlay back. An activation also rebuilds the index, so a file that cannot be
 * restored is reported and not fatal.
 */
export async function restoreOverlay(workspace: string): Promise<string | undefined> {
  const ws = path.resolve(workspace)
  const file = path.join(ws, 'AGENTS.local.md')
  const parked = path.join(memoryDir(ws), PARKED_OVERLAY)
  try {
    await fs.stat(parked)
  } catch {
    return undefined
  }
  try {
    const existing = await fs.readFile(file, 'utf8')
    if (!existing.startsWith(OVERLAY_MARKER)) {
      return `工作区里已有一个你自己写的 AGENTS.local.md，收着的那份仍在 .dsh-evergreen/${PARKED_OVERLAY}。`
    }
  } catch {
    // Nothing at the root: the normal case.
  }
  try {
    await fs.rm(file, { force: true })
    await fs.rename(parked, file)
  } catch (error) {
    return `放回 AGENTS.local.md 失败（${(error as Error).message}）。`
  }
  return `已放回 AGENTS.local.md（来自 .dsh-evergreen/${PARKED_OVERLAY}）。`
}
