import { Option, Schema } from 'effect'
import { LABELS } from '../helix/constants.ts'
import { reservedNoteKeyViolation } from './keys.ts'
import { BrainScope, MAX_MEMBERS_SCOPE_USER_IDS, orgScope } from './scope.ts'

export const WorkspaceId = Schema.String.pipe(Schema.brand('WorkspaceId'))
export type WorkspaceId = typeof WorkspaceId.Type

export const ItemId = Schema.String.pipe(Schema.brand('ItemId'))
export type ItemId = typeof ItemId.Type

export const Kind = Schema.String.pipe(Schema.brand('Kind'))
export type Kind = typeof Kind.Type

export const CORE_ITEM_TYPES = [
  'person',
  'team',
  'project',
  'task',
  'meeting',
  'document',
  'decision',
] as const
export const BrainItemType = Schema.Literals(CORE_ITEM_TYPES)
export type BrainItemType = typeof BrainItemType.Type

export const BrainIndexStatus = Schema.Literals([
  'processing',
  'ready',
  'failed',
])
export type BrainIndexStatus = typeof BrainIndexStatus.Type

export const MentionSpan = Schema.Struct({
  start: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  end: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type MentionSpan = typeof MentionSpan.Type

/**
 * A Meeting's eligible workspace attendees. Kept apart from scope so an
 * approved Meeting can be visible to the workspace without losing who
 * attended.
 */
export const MeetingAttendeeUserIds = Schema.Array(
  Schema.String.check(Schema.isMinLength(1)),
).check(Schema.isMaxLength(MAX_MEMBERS_SCOPE_USER_IDS))

export class AgentActor extends Schema.Class<AgentActor>('AgentActor')({
  _tag: Schema.tag('Agent'),
  agentId: Schema.String,
  runId: Schema.String,
}) {}

export class HumanActor extends Schema.Class<HumanActor>('HumanActor')({
  _tag: Schema.tag('Human'),
  userId: Schema.String,
}) {}

export const Actor = Schema.Union([AgentActor, HumanActor])
export type Actor = typeof Actor.Type

export class Origin extends Schema.Class<Origin>('Origin')({
  actor: Actor,
  fromItem: Schema.optional(ItemId),
  at: Schema.DateTimeUtc,
}) {}

export class Canonical extends Schema.Class<Canonical>('Canonical')({
  type: Schema.String,
  value: Schema.String,
}) {}

export class BrainItem extends Schema.Class<BrainItem>('BrainItem')({
  id: ItemId,
  tenantId: WorkspaceId,
  kind: Kind,
  type: Schema.optional(BrainItemType),
  label: Schema.String,
  summary: Schema.optional(Schema.String),
  r2Key: Schema.optional(Schema.String),
  /** Byte size of the stored bytes; feeds the Files & Folders size column. */
  sizeBytes: Schema.optional(Schema.Number),
  /** Last time the stored bytes were replaced in place; unset until then. */
  updatedAt: Schema.optional(Schema.DateTimeUtc),
  canonical: Schema.optional(Canonical),
  taskStatus: Schema.optional(Schema.String),
  assigneeAgentId: Schema.optional(Schema.String),
  attendeeUserIds: Schema.optional(MeetingAttendeeUserIds),
  indexed: Schema.Boolean,
  indexStatus: Schema.optional(BrainIndexStatus),
  indexError: Schema.optional(Schema.String),
  origin: Origin,
  body: Schema.optional(Schema.String),
  scope: Schema.optional(BrainScope),
  occurredAt: Schema.optional(Schema.DateTimeUtc),
  /** Identifies the last conditional save of an item that writers share. */
  revision: Schema.optional(Schema.String),
}) {}

/** Decodes semantic type fields without making old or malformed rows unreadable. */
export const readBrainItemTypeFields = (raw: {
  readonly type?: unknown
  readonly taskStatus?: unknown
  readonly assigneeAgentId?: unknown
  readonly attendeeUserIds?: unknown
}): Pick<
  BrainItem,
  'type' | 'taskStatus' | 'assigneeAgentId' | 'attendeeUserIds'
> => {
  const type = Option.getOrUndefined(
    Schema.decodeUnknownOption(BrainItemType)(raw.type),
  )
  const taskStatus =
    type === 'task'
      ? Option.getOrUndefined(
          Schema.decodeUnknownOption(Schema.String)(raw.taskStatus),
        )
      : undefined
  const assigneeAgentId =
    type === 'task'
      ? Option.getOrUndefined(
          Schema.decodeUnknownOption(Schema.String)(raw.assigneeAgentId),
        )
      : undefined
  const attendeeUserIds =
    type === 'meeting'
      ? Option.getOrUndefined(
          Schema.decodeUnknownOption(MeetingAttendeeUserIds)(
            raw.attendeeUserIds,
          ),
        )
      : undefined

  return {
    ...(type === undefined ? {} : { type }),
    ...(attendeeUserIds === undefined ? {} : { attendeeUserIds }),
    ...(taskStatus === undefined ? {} : { taskStatus }),
    ...(assigneeAgentId === undefined ? {} : { assigneeAgentId }),
  }
}

export class NewBrainItem extends Schema.Class<NewBrainItem>('NewBrainItem')({
  tenantId: WorkspaceId,
  kind: Kind,
  type: Schema.optional(BrainItemType),
  label: Schema.String,
  summary: Schema.optional(Schema.String),
  r2Key: Schema.optional(Schema.String),
  sizeBytes: Schema.optional(Schema.Number),
  updatedAt: Schema.optional(Schema.DateTimeUtc),
  canonical: Schema.optional(Canonical),
  taskStatus: Schema.optional(Schema.String),
  assigneeAgentId: Schema.optional(Schema.String),
  attendeeUserIds: Schema.optional(MeetingAttendeeUserIds),
  indexStatus: Schema.optional(BrainIndexStatus),
  indexError: Schema.optional(Schema.String),
  origin: Origin,
  body: Schema.optional(Schema.String),
  scope: Schema.optional(BrainScope),
  occurredAt: Schema.optional(Schema.DateTimeUtc),
}) {}

/** Validates type-only properties and reserved Note key prefixes before Garden writes an item. */
export const NewBrainItemForWrite = NewBrainItem.check(
  Schema.makeFilter((item) =>
    item.type === 'task' ||
    (item.taskStatus === undefined && item.assigneeAgentId === undefined)
      ? undefined
      : 'taskStatus and assigneeAgentId require type task',
  ),
  Schema.makeFilter((item) =>
    item.type === 'meeting' || item.attendeeUserIds === undefined
      ? undefined
      : 'attendeeUserIds requires type meeting',
  ),
  Schema.makeFilter((item) =>
    item.canonical === undefined ||
    item.kind === LABELS.File ||
    item.kind === LABELS.Section
      ? undefined
      : reservedNoteKeyViolation(item.canonical),
  ),
)

export class SearchHit extends Schema.Class<SearchHit>('SearchHit')({
  item: BrainItem,
  score: Schema.Number,
  bm25Score: Schema.optional(Schema.Number),
  distance: Schema.optional(Schema.Number),
  cite: Schema.optional(Schema.String),
  freshness: Schema.optional(Schema.Number),
  rankScore: Schema.optional(Schema.Number),
}) {}

export const MentionObservation = Schema.Struct({
  tenantId: WorkspaceId,
  itemId: ItemId,
  text: Schema.String,
  span: Schema.optionalKey(MentionSpan),
  origin: Origin,
})
export type MentionObservation = typeof MentionObservation.Type

export const BrainEdge = Schema.Struct({
  id: Schema.String,
  from: ItemId,
  to: ItemId,
  edge: Schema.String,
  origin: Schema.optionalKey(Origin),
  mention: Schema.optionalKey(MentionObservation),
})
export type BrainEdge = typeof BrainEdge.Type

export const BrainNeighborhood = Schema.Struct({
  items: Schema.Array(BrainItem),
  edges: Schema.Array(BrainEdge),
})
export type BrainNeighborhood = typeof BrainNeighborhood.Type

export const scopeOf = (item: { readonly scope?: BrainScope }): BrainScope =>
  item.scope ?? orgScope()
