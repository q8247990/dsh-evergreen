/** Domain registry and plugin configuration types. */

export type DriveMode = 'session' | 'schedule' | 'event'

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

export interface EvergreenConfig {
  hintEnabled: boolean
  gateEnabled: boolean
}
