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
  id: string
  createdAt: string
  /** Tool whose call was intercepted (write / edit / apply_patch). */
  tool: string
  /** Workspace-relative target path. */
  target: string
  reason: string
  status: 'pending' | 'applied'
  /** Original tool arguments, enough to replay the write. */
  args: Record<string, unknown>
  appliedAt?: string
}

/** One resolved activation policy for a mounted plugin. */
export interface WorkspaceActivation {
  /** Workspace directories to act in; `['*']` means all, `[]` means none. */
  enabled: string[]
  /** Workspace directories excluded even when enabled; `['*']` disables all. Wins over `enabled`. */
  disabled: string[]
}

/** Runtime configuration; every field has a schema default or a documented default. */
export interface EvergreenConfig {
  hintEnabled: boolean
  gateEnabled: boolean
  historyEnabled: boolean
  /**
   * Workspaces this plugin acts in, as absolute paths. `['*']` means every
   * workspace, `[]` means none, and otherwise only the listed workspaces see
   * the tools, hints, gate, and history.
   */
  enabledWorkspaces: string[]
  /** Workspaces excluded even when enabled. `['*']` disables every workspace. */
  disabledWorkspaces: string[]
}

/** Config before activation is resolved, including the deprecated `workspaces` key. */
export interface EvergreenConfigInput extends Partial<EvergreenConfig> {
  /**
   * @deprecated Use `enabledWorkspaces`. Legacy allowlist: empty or `['*']`
   * meant every workspace; otherwise only the listed workspaces were enabled.
   * Read only when `enabledWorkspaces` is absent.
   */
  workspaces?: string[]
}
