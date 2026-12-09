/** Domain registry, proposals, and plugin configuration types. */

export type DriveMode = 'session' | 'schedule' | 'event'

/** One knowledge-ownership unit inside a workspace. */
export interface DomainRecord {
  /** Stable domain id, unique inside one workspace. */
  id: string
  /** Workspace-relative directories the domain owns. */
  roots: string[]
  /** Human owner responsible for the domain. */
  owner: string
  /** Workspace-relative path prefixes this domain may write. */
  writeScopes: string[]
  driveMode: DriveMode
  /** Explicit exceptions (paths or rules) that override the default gate. */
  exceptions?: string[]
}

/** One out-of-scope write captured for human review instead of being executed. */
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
