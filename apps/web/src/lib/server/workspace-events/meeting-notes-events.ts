import { sql } from 'drizzle-orm'
import type { Db } from '../db'
import type { MeetingNotesChange } from '../meeting-source/notes-change'
import { emitWorkspaceEvent } from './emit'

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0]

type SavedChange = Extract<MeetingNotesChange, { change: 'saved' }>

async function attachmentGeneration(
  tx: Transaction,
  workspaceId: string,
  fileId: string,
  meetingKey: string,
): Promise<number> {
  const result = await tx.execute<{ count: string }>(sql`
    select count(*)::text as count
    from public.workspace_event
    where workspace_id = ${workspaceId}
      and type in ('meeting.notes.detached.v1', 'meeting.notes.deleted.v1')
      and payload->>'file_id' = ${fileId}
      and (
        type = 'meeting.notes.deleted.v1'
        or payload->>'meeting_key' = ${meetingKey}
      )
  `)
  return Number(result.rows[0]?.count ?? 0)
}

async function readyOccurrence(
  tx: Transaction,
  workspaceId: string,
  event: SavedChange,
  fileId: string,
  meetingKey: string,
): Promise<number> {
  const result = await tx.execute<{ count: string }>(sql`
    select count(*)::text as count
    from public.workspace_event
    where workspace_id = ${workspaceId}
      and type = 'meeting.notes.ready.v1'
      and payload->>'meeting_key' = ${meetingKey}
      and payload->>'file_id' = ${fileId}
      and payload->>'modified_time' = ${event.modifiedTime}
      and payload->>'content_hash' = ${event.contentHash}
  `)
  return Number(result.rows[0]?.count ?? 0)
}

async function emitReady(
  tx: Transaction,
  event: SavedChange,
  meetingKey: string,
  source: 'save' | 'attach' | 'reconcile',
) {
  const fileId = event.fileKey.slice('gdrive:'.length)
  const generation = await attachmentGeneration(
    tx,
    event.workspaceId,
    fileId,
    meetingKey,
  )
  const occurrence =
    source === 'reconcile'
      ? await readyOccurrence(tx, event.workspaceId, event, fileId, meetingKey)
      : 0
  const base = `ready:${meetingKey}:${fileId}:${event.modifiedTime}:${event.contentHash}:g${generation}`
  const dedupeKey =
    source === 'save'
      ? base
      : source === 'attach'
        ? `${base}:attach`
        : `${base}:reconcile:${occurrence}`
  await emitWorkspaceEvent(tx, {
    workspaceId: event.workspaceId,
    type: 'meeting.notes.ready.v1',
    scope: { kind: 'workspace' },
    dedupeKey,
    payload: {
      meeting_key: meetingKey,
      meeting_item_id: event.meetingItemIds?.[meetingKey] ?? null,
      file_id: fileId,
      notes_item_id: event.notesItemId ?? null,
      modified_time: event.modifiedTime,
      content_hash: event.contentHash,
      lead_user_id: event.leadUserId ?? null,
    },
  })
}

export async function emitMeetingNotesChange(
  tx: Transaction,
  event: MeetingNotesChange,
) {
  const fileId = event.fileKey.slice('gdrive:'.length)
  if (event.change === 'saved') {
    for (const meetingKey of event.meetingKeys) {
      await emitReady(tx, event, meetingKey, event.source ?? 'save')
    }
    return
  }
  if (event.change === 'detached') {
    for (const meetingKey of event.meetingKeys) {
      const generation = await attachmentGeneration(
        tx,
        event.workspaceId,
        fileId,
        meetingKey,
      )
      await emitWorkspaceEvent(tx, {
        workspaceId: event.workspaceId,
        type: 'meeting.notes.detached.v1',
        scope: { kind: 'workspace' },
        dedupeKey: `detached:${meetingKey}:${fileId}:g${generation}`,
        payload: { meeting_key: meetingKey, file_id: fileId },
      })
    }
    return
  }
  const previous = await tx.execute<{ count: string }>(sql`
    select count(*)::text as count
    from public.workspace_event
    where workspace_id = ${event.workspaceId}
      and type = 'meeting.notes.deleted.v1'
      and payload->>'file_id' = ${fileId}
  `)
  const generation = Number(previous.rows[0]?.count ?? 0)
  await emitWorkspaceEvent(tx, {
    workspaceId: event.workspaceId,
    type: 'meeting.notes.deleted.v1',
    scope: { kind: 'workspace' },
    dedupeKey: `deleted:${fileId}:g${generation}`,
    payload: { file_id: fileId },
  })
}
