import {
  parseWorkspaceEvent,
  type WorkspaceEventPayload,
  type WorkspaceEventScope,
  type WorkspaceEventType,
} from '@garden/core/events'
import { workspaceEvent } from '@garden/db/schema'
import { sql } from 'drizzle-orm'
import { WorkspaceEventValidationError } from './errors'
import {
  lockWorkspaceEventConsumers,
  type WorkspaceEventTransaction,
} from './locks'

type Transaction = WorkspaceEventTransaction

export type EmitWorkspaceEventInput<Type extends WorkspaceEventType> = {
  readonly workspaceId: string
  readonly type: Type
  readonly scope: WorkspaceEventScope
  readonly payload: WorkspaceEventPayload<Type>
  readonly dedupeKey: string
}

export type EmitWorkspaceEventResult =
  | { readonly inserted: true; readonly eventId: string; readonly seq: number }
  | { readonly inserted: false }

/**
 * Appends one event in the caller's transaction and creates a pending delivery
 * for every registered consumer in that same transaction. A duplicate dedupe
 * key inserts nothing and creates no deliveries.
 */
export async function emitWorkspaceEvent<Type extends WorkspaceEventType>(
  tx: Transaction,
  input: EmitWorkspaceEventInput<Type>,
): Promise<EmitWorkspaceEventResult> {
  const parsed = parseWorkspaceEvent(input.type, input.scope, input.payload)
  if (!parsed.ok) {
    throw new WorkspaceEventValidationError({ message: parsed.message })
  }
  const scopeId =
    parsed.scope.kind === 'workspace'
      ? null
      : parsed.scope.kind === 'team'
        ? parsed.scope.teamId
        : parsed.scope.userId
  const [event] = await tx
    .insert(workspaceEvent)
    .values({
      workspaceId: input.workspaceId,
      type: parsed.type,
      payload: parsed.payload,
      scopeKind: parsed.scope.kind,
      scopeId,
      dedupeKey: input.dedupeKey,
    })
    .onConflictDoNothing({
      target: [
        workspaceEvent.workspaceId,
        workspaceEvent.type,
        workspaceEvent.dedupeKey,
      ],
    })
    .returning({ id: workspaceEvent.id, seq: workspaceEvent.seq })
  if (!event) return { inserted: false }

  await lockWorkspaceEventConsumers(tx)
  // Keep the consumer rows locked while this event is uncommitted. A
  // consumer that completes a higher visible seq will either wait for this
  // transaction or clamp its position back after it commits.
  await tx.execute(sql`
    select consumer_id
    from public.workspace_event_consumer
    order by consumer_id
    for update
  `)
  await tx.execute(sql`
    insert into public.workspace_event_delivery (consumer_id, event_id, event_seq)
    select consumer_id, ${event.id}::uuid, ${event.seq}::bigint
    from public.workspace_event_consumer
    on conflict (consumer_id, event_id) do nothing
  `)
  // A transaction that committed a lower seq after a consumer moved past it
  // must not sit below the position: pruning would remove the undelivered
  // event. Clamp the position until the late event is delivered.
  await tx.execute(sql`
    update public.workspace_event_consumer
    set position = least(position, ${event.seq}::bigint - 1), updated_at = now()
    where position >= ${event.seq}::bigint
  `)
  return { inserted: true, eventId: event.id, seq: event.seq }
}
