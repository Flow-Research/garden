import { z } from 'zod'

const workspaceScope = z.strictObject({ kind: z.literal('workspace') })
const teamScope = z.strictObject({
  kind: z.literal('team'),
  teamId: z.uuid(),
})
const ownerScope = z.strictObject({
  kind: z.literal('owner'),
  userId: z.uuid(),
})
const privateScope = z.strictObject({
  kind: z.literal('private'),
  userId: z.uuid(),
})

/** Who may read an event from the log. Every event must name one. */
export const workspaceEventScopeSchema = z.discriminatedUnion('kind', [
  workspaceScope,
  teamScope,
  ownerScope,
  privateScope,
])
export type WorkspaceEventScope = z.infer<typeof workspaceEventScopeSchema>

const fileId = z.string().min(1)
const meetingKey = z.string().min(1)
const contentHash = z.string().regex(/^[0-9a-f]{64}$/)

const meetingNotesReadyPayload = z.strictObject({
  meeting_key: meetingKey,
  meeting_item_id: z.string().min(1).nullable(),
  file_id: fileId,
  notes_item_id: z.string().min(1).nullable(),
  modified_time: z.string().min(1),
  content_hash: contentHash,
  lead_user_id: z.uuid().nullable(),
})

const meetingNotesDetachedPayload = z.strictObject({
  meeting_key: meetingKey,
  file_id: fileId,
})

const meetingNotesDeletedPayload = z.strictObject({
  file_id: fileId,
})

/**
 * One registry for every workspace event. A producer cannot insert a type
 * whose payload has not been declared here, and each definition fixes the
 * scope kinds it may use. Add an event type by adding an entry here and a DB
 * constraint in `packages/db/src/schema/workspace-events.ts`.
 */
export const workspaceEventDefinitions = {
  'meeting.notes.ready.v1': {
    scope: 'workspace',
    payload: meetingNotesReadyPayload,
  },
  'meeting.notes.detached.v1': {
    scope: 'workspace',
    payload: meetingNotesDetachedPayload,
  },
  'meeting.notes.deleted.v1': {
    scope: 'workspace',
    payload: meetingNotesDeletedPayload,
  },
} as const

export type WorkspaceEventType = keyof typeof workspaceEventDefinitions
export type WorkspaceEventPayload<Type extends WorkspaceEventType> = z.infer<
  (typeof workspaceEventDefinitions)[Type]['payload']
>

export function parseWorkspaceEvent(
  type: string,
  scope: unknown,
  payload: unknown,
):
  | {
      readonly ok: true
      readonly type: WorkspaceEventType
      readonly scope: WorkspaceEventScope
      readonly payload: unknown
    }
  | { readonly ok: false; readonly message: string } {
  if (!Object.hasOwn(workspaceEventDefinitions, type)) {
    return { ok: false, message: `Unregistered workspace event type: ${type}` }
  }
  const definition = workspaceEventDefinitions[type as WorkspaceEventType]
  const parsedScope = workspaceEventScopeSchema.safeParse(scope)
  if (!parsedScope.success) {
    return { ok: false, message: 'Workspace event scope is missing or invalid' }
  }
  if (parsedScope.data.kind !== definition.scope) {
    return {
      ok: false,
      message: `Workspace event ${type} must use ${definition.scope} scope`,
    }
  }
  const parsedPayload = definition.payload.safeParse(payload)
  if (!parsedPayload.success) {
    return {
      ok: false,
      message: `Invalid payload for workspace event ${type}`,
    }
  }
  return {
    ok: true,
    type: type as WorkspaceEventType,
    scope: parsedScope.data,
    payload: parsedPayload.data,
  }
}
