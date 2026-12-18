import type { Result } from 'better-result'
import type { ConnectorSyncError } from './errors'

export type ConnectorSyncOwner = {
  readonly workspaceId: string
  readonly userId: string
  readonly connector: string
}

export type ConnectorChoice = {
  readonly sourceId: string
  readonly name: string
}

export type ConnectorItemRef = {
  readonly itemId: string
  readonly version: string
}

export type ConnectorItemRead =
  | { readonly kind: 'skip' }
  | {
      readonly kind: 'document'
      readonly label: string
      readonly body: string
      readonly version: string
    }
  | { readonly kind: 'changed' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'unavailable' }

export type ConnectorItemRetention = 'keep' | 'drop' | 'unknown'

export type ConnectorSyncCounts = {
  readonly copied: number
  readonly skipped: number
  readonly deleted: number
  readonly failed: number
}

export type ConnectorSyncOutcome =
  | { readonly kind: 'empty' }
  | { readonly kind: 'superseded' }
  | { readonly kind: 'needs_reconnect' }
  | ({ readonly kind: 'synced' } & ConnectorSyncCounts)

/** App-specific list and read. The core owns skip, write, and delete. */
export type ConnectorSyncAdapter = {
  readonly connector: string
  listItems: (input: {
    readonly owner: ConnectorSyncOwner
    readonly sources: readonly ConnectorChoice[]
  }) => Promise<Result<readonly ConnectorItemRef[], ConnectorSyncError>>
  readItem: (input: {
    readonly owner: ConnectorSyncOwner
    readonly itemId: string
    readonly previousVersion?: string
  }) => Promise<Result<ConnectorItemRead, ConnectorSyncError>>
  retainsItem: (input: {
    readonly owner: ConnectorSyncOwner
    readonly itemId: string
    readonly sources: readonly ConnectorChoice[]
  }) => Promise<Result<ConnectorItemRetention, ConnectorSyncError>>
}
