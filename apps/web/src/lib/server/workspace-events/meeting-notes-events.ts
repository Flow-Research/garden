import { sql } from 'drizzle-orm'
import type { MeetingNotesChange } from '../meeting-source/notes-change'
import { emitWorkspaceEvent } from './emit'
import type { WorkspaceEventTransaction } from './locks'

type SavedChange = Extract<MeetingNotesChange, { change: 'saved' }>
type Transaction = WorkspaceEventTransaction

async function readOccurrence(
  tx: Transaction,
  workspaceId: string,
  key: string,
): Promise<number> {
  const result = await tx.execute<{ value: string }>(sql`
    select value::text as value
    from public.workspace_event_occurrence
    where workspace_id = ${workspaceId} and key = ${key}
  `)
  return Number(result.rows[0]?.value ?? 0)
}

async function bumpOccurrence(
  tx: Transaction,
  workspaceId: string,
  key: string,
): Promise<number> {
  const result = await tx.execute<{ value: string }>(sql`
    insert into public.workspace_event_occurrence (workspace_id, key, value)
    values (${workspaceId}, ${key}, 1)
    on conflict (workspace_id, key) do update
      set value = public.workspace_event_occurrence.value + 1,
          updated_at = now()
    returning value::text as value
  `)
  return Number(result.rows[0]?.value ?? 0)
}

async function markReadyOccurrence(
  tx: Transaction,
  workspaceId: string,
  key: string,
) {
  await tx.execute(sql`
    insert into public.workspace_event_occurrence (workspace_id, key, value)
    values (${workspaceId}, ${key}, 1)
    on conflict (workspace_id, key) do nothing
  `)
}

async function readyBase(
  tx: Transaction,
  workspaceId: string,
  fileId: string,
  meetingKey: string,
  version: { modifiedTime: string; contentHash: string },
) {
  const detachGeneration = await readOccurrence(
    tx,
    workspaceId,
    `detach:${meetingKey}:${fileId}`,
  )
  const deleteGeneration = await readOccurrence(
    tx,
    workspaceId,
    `delete:${fileId}`,
  )
  return `ready:${meetingKey}:${fileId}:${version.modifiedTime}:${version.contentHash}:d${detachGeneration}:x${deleteGeneration}`
}

async function emitReady(
  tx: Transaction,
  event: SavedChange,
  meetingKey: string,
  source: 'save' | 'attach' | 'reconcile',
) {
  const fileId = event.fileKey.slice('gdrive:'.length)
  const base = await readyBase(tx, event.workspaceId, fileId, meetingKey, event)
  // A repaired link can outlive the attempt that created it; the next ready
  // event (or the repair itself) clears that pending marker.
  await tx.execute(sql`
    delete from public.workspace_event_occurrence
    where workspace_id = ${event.workspaceId}
      and key = ${`repair-pending:${meetingKey}:${fileId}`}
  `)
  const markerKey = `ready-marker:${base}`
  let dedupeKey = base
  if (source === 'save' || source === 'attach') {
    // Save checkpoints and unchanged Calendar syncs repeat the same attach
    // notification. The durable marker survives event pruning.
    if ((await readOccurrence(tx, event.workspaceId, markerKey)) > 0) return
  } else {
    // A missing-link repair is a fresh event even after the original save
    // marker, while a retry inside a rolled-back transaction reuses its count.
    const occurrence = await bumpOccurrence(
      tx,
      event.workspaceId,
      `ready-repair:${base}`,
    )
    dedupeKey = `${base}:r${occurrence}`
  }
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
      lead_user_id: event.leadUserIds
        ? (event.leadUserIds[meetingKey] ?? null)
        : (event.leadUserId ?? null),
    },
  })
  await markReadyOccurrence(tx, event.workspaceId, markerKey)
}

export async function emitMeetingNotesChange(
  tx: Transaction,
  event: MeetingNotesChange,
) {
  if (event.notifyWorkspaceEvent === false) return
  const fileId = event.fileKey.slice('gdrive:'.length)
  if (event.change === 'saved') {
    const readyKeys = event.readyMeetingKeys ?? event.meetingKeys
    for (const meetingKey of event.meetingKeys) {
      if (!readyKeys.includes(meetingKey)) continue
      await emitReady(tx, event, meetingKey, event.source ?? 'save')
    }
    return
  }
  if (event.change === 'detached') {
    for (const meetingKey of event.meetingKeys) {
      const generation = await bumpOccurrence(
        tx,
        event.workspaceId,
        `detach:${meetingKey}:${fileId}`,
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
  const generation = await bumpOccurrence(
    tx,
    event.workspaceId,
    `delete:${fileId}`,
  )
  await emitWorkspaceEvent(tx, {
    workspaceId: event.workspaceId,
    type: 'meeting.notes.deleted.v1',
    scope: { kind: 'workspace' },
    dedupeKey: `deleted:${fileId}:g${generation}`,
    payload: { file_id: fileId },
  })
  await tx.execute(sql`
    update public.workspace_event_occurrence
    set value = 2, updated_at = now()
    where workspace_id = ${event.workspaceId}
      and key like ${`delete-pending:${fileId}:%`}
      and value = 1
  `)
}
