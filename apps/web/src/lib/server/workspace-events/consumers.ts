import type {
  WorkspaceEventScope,
  WorkspaceEventType,
} from '@garden/core/events'

export type WorkspaceEventRecord = {
  readonly id: string
  readonly seq: number
  readonly workspaceId: string
  readonly type: WorkspaceEventType
  readonly payload: unknown
  readonly scope: WorkspaceEventScope
  readonly createdAt: Date
}

/** One server-side consumer. The registry below is the only way to register. */
export type WorkspaceEventConsumer = {
  readonly id: string
  readonly handle: (event: WorkspaceEventRecord) => Promise<void>
}

export const workspaceEventConsumers: readonly WorkspaceEventConsumer[] = []
