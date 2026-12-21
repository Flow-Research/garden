import { describe, expect, it } from 'vitest'
import {
  parseWorkspaceEvent,
  workspaceEventDefinitions,
  workspaceEventScopeSchema,
} from './index'

const contentHash = 'a'.repeat(64)
const readyPayload = {
  meeting_key: 'calendar:primary:event-1',
  meeting_item_id: 'meeting-item-1',
  file_id: 'drive-file-1',
  notes_item_id: 'notes-item-1',
  modified_time: '2026-12-01T15:00:00.000Z',
  content_hash: contentHash,
  lead_user_id: '00000000-0000-4000-8000-000000000001',
}

describe('workspace event registry', () => {
  it('accepts every registered event with a valid scope and payload', () => {
    expect(
      parseWorkspaceEvent(
        'meeting.notes.ready.v1',
        { kind: 'workspace' },
        readyPayload,
      ).ok,
    ).toBe(true)
    expect(
      parseWorkspaceEvent(
        'meeting.notes.detached.v1',
        { kind: 'workspace' },
        { meeting_key: 'calendar:primary:event-1', file_id: 'drive-file-1' },
      ).ok,
    ).toBe(true)
    expect(
      parseWorkspaceEvent(
        'meeting.notes.deleted.v1',
        { kind: 'workspace' },
        { file_id: 'drive-file-1' },
      ).ok,
    ).toBe(true)
    expect(Object.keys(workspaceEventDefinitions)).toHaveLength(3)
  })

  it('rejects unregistered event types', () => {
    const parsed = parseWorkspaceEvent(
      'meeting.notes.unknown.v1',
      { kind: 'workspace' },
      readyPayload,
    )
    expect(parsed).toEqual({
      ok: false,
      message: expect.stringContaining('Unregistered'),
    })
  })

  it('rejects a missing or invalid scope and the wrong scope kind', () => {
    expect(
      parseWorkspaceEvent('meeting.notes.ready.v1', undefined, readyPayload).ok,
    ).toBe(false)
    expect(
      parseWorkspaceEvent(
        'meeting.notes.ready.v1',
        { kind: 'team', teamId: '00000000-0000-4000-8000-000000000002' },
        readyPayload,
      ).ok,
    ).toBe(false)
    expect(workspaceEventScopeSchema.safeParse({ kind: 'team' }).success).toBe(
      false,
    )
  })

  it('rejects payloads outside the event schema', () => {
    expect(
      parseWorkspaceEvent(
        'meeting.notes.ready.v1',
        { kind: 'workspace' },
        { ...readyPayload, content_hash: 'not-a-hash' },
      ).ok,
    ).toBe(false)
    expect(
      parseWorkspaceEvent(
        'meeting.notes.ready.v1',
        { kind: 'workspace' },
        { ...readyPayload, extra: true },
      ).ok,
    ).toBe(false)
  })
})
