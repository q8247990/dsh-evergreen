/** Domain registry, proposals, and plugin configuration types. */

/**
 * One named area of a workspace: a semantic, human-readable name plus the paths
 * it covers. The name is the handle every tool uses — there is no separate id —
 * and it is what a model matches on when deciding whether an area already exists.
 */
export interface DomainRecord {
  /** Unique, natural-language name (any script). Also the history file label. */
  name: string
  /** Workspace-relative files or directories covered by this area. */
  paths: string[]
}

/** One write captured for human review instead of being executed. */
export interface ProposalRecord {
  /** Format version of this proposal file. Older files have no field and are read as version 1. */
  version?: 1
  id: string
  createdAt: string
  /** Tool whose call was intercepted (write / edit / apply_patch / str_replace_editor / a future fs tool). */
  tool: string
  /** Workspace-relative target path. */
  target: string
  reason: string
  status: 'pending' | 'applied'
  /** Original tool arguments, enough to replay the write. */
  args: Record<string, unknown>
  /** The target as it was when the proposal was written; a replay refuses a changed target. */
  targetState?: {
    exists: boolean
    mtimeMs?: number
    size?: number
  }
  appliedAt?: string
}

/**
 * One resolved **legacy** activation policy. Kept only so the one-time import in `activate.ts`
 * can answer "was this workspace enabled before activation markers existed?".
 */
export interface WorkspaceActivation {
  /** Workspace directories to act in; `['*']` means all, `[]` means none. */
  enabled: string[]
  /** Workspace directories excluded even when enabled; `['*']` disables all. Wins over `enabled`. */
  disabled: string[]
}

/**
 * Runtime configuration; every field has a schema default.
 *
 * Which workspaces the plugin acts in is **not** configuration: it is
 * `.dsh-evergreen/activation.json` in the workspace itself. See `docs/SCOPE.md`.
 */
export interface EvergreenConfig {
  hintEnabled: boolean
  gateEnabled: boolean
  historyEnabled: boolean
}

/** Config as it arrives from the profile, including the three deprecated workspace lists. */
export interface EvergreenConfigInput extends Partial<EvergreenConfig> {
  /**
   * @deprecated Removed. Where the plugin acts is the workspace's own
   * `.dsh-evergreen/activation.json`; these lists are read once, to migrate a
   * workspace that was already in use, and then never decide anything.
   */
  enabledWorkspaces?: string[]
  /**
   * @deprecated See `enabledWorkspaces`.
   */
  disabledWorkspaces?: string[]
  /**
   * @deprecated Legacy allowlist: empty or `['*']` meant every workspace;
   * otherwise only the listed workspaces were enabled. See `enabledWorkspaces`.
   */
  workspaces?: string[]
}
