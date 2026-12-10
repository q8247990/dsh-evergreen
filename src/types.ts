/** Domain registry, proposals, and plugin configuration types. */

/**
 * One named area of a workspace: a set of paths that the plugin indexes and
 * treats as writable. It is a collaboration boundary, not an ownership record:
 * any session may open one, and the dream consolidates duplicates later.
 */
export interface DomainRecord {
  /** Stable domain id, unique inside one workspace. */
  id: string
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
  status: 'pending' | 'applied' | 'rejected'
  /** Original tool arguments, enough to replay the write. */
  args: Record<string, unknown>
  appliedAt?: string
}

/** Runtime configuration; every field has a schema default. */
export interface EvergreenConfig {
  hintEnabled: boolean
  gateEnabled: boolean
  historyEnabled: boolean
}
