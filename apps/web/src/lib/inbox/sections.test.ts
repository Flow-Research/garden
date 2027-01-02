import { describe, expect, it } from 'vitest'
import type { InboxItem, InboxItemType } from '@garden/core/types'
import {
  INBOX_ITEM_PLACES,
  needsYouCount,
  needsYouSections,
  placeOfItem,
  updateThreads,
} from './sections'
import { groupInboxItems } from './threads'

let next = 0
const item = (
  type: InboxItemType,
  changes: Partial<InboxItem> = {},
): InboxItem => {
  next += 1
  return {
    id: `item-${next}`,
    workspace_id: 'ws',
    recipient_type: 'member',
    recipient_id: 'me',
    actor_type: null,
    actor_id: null,
    type,
    severity: 'info',
    issue_id: null,
    title: `${type} ${next}`,
    body: null,
    issue_status: null,
    read: false,
    archived: false,
    created_at: new Date(Date.UTC(2026, 11, 1, 0, next)).toISOString(),
    details: null,
    ...changes,
  }
}

describe('where each Inbox item goes', () => {
  it.each([
    ['waiting_for_input', 'questions'],
    ['agent_blocked', 'questions'],
    ['review_requested', 'approvals'],
    ['wp_review', 'work'],
    ['meeting_approval', 'notes'],
    ['issue_assigned', 'updates'],
    ['unassigned', 'updates'],
    ['assignee_changed', 'updates'],
    ['status_changed', 'updates'],
    ['priority_changed', 'updates'],
    ['due_date_changed', 'updates'],
    ['new_comment', 'updates'],
    ['mentioned', 'updates'],
    ['task_completed', 'updates'],
    ['task_failed', 'updates'],
    ['connector_needed', 'updates'],
    ['agent_completed', 'updates'],
    ['reaction_added', 'updates'],
  ] as const)('%s goes to %s', (type, place) => {
    expect(placeOfItem(item(type))).toBe(place)
  })

  it('places every item type', () => {
    expect(Object.keys(INBOX_ITEM_PLACES)).toHaveLength(19)
  })

  it('puts decisions and other Brain knowledge in one group', () => {
    const decision = item('brain_proposal', {
      details: { proposal_type: 'decision' },
    })
    const knowledge = item('brain_proposal', {
      details: { proposal_type: 'knowledge' },
    })
    expect(placeOfItem(decision)).toBe('decisions')
    expect(placeOfItem(knowledge)).toBe('decisions')
  })

  it('ignores severity: an action_required mention is an update', () => {
    expect(
      placeOfItem(item('mentioned', { severity: 'action_required' })),
    ).toBe('updates')
  })
})

describe('Needs you', () => {
  it('counts every waiting item, read or unread, and no updates', () => {
    const threads = groupInboxItems([
      item('waiting_for_input', { read: true }),
      item('meeting_approval'),
      item('review_requested', { read: true }),
      item('new_comment'),
      item('issue_assigned', { severity: 'action_required' }),
    ])
    expect(needsYouCount(threads)).toBe(3)
  })

  it('is empty when nothing waits', () => {
    const threads = groupInboxItems([item('new_comment'), item('mentioned')])
    expect(needsYouCount(threads)).toBe(0)
    expect(needsYouSections(threads)).toEqual([])
    expect(updateThreads(threads)).toHaveLength(2)
  })

  it('orders groups, oldest first inside each, and leaves out empty ones', () => {
    const newer = item('meeting_approval')
    const question = item('waiting_for_input')
    const older = item('meeting_approval', {
      created_at: '2026-11-01T00:00:00.000Z',
    })
    const sections = needsYouSections(groupInboxItems([newer, question, older]))
    expect(sections.map((section) => section.label)).toEqual([
      'Questions for you',
      'Notes to share',
    ])
    expect(sections[1]?.threads.map((thread) => thread.latest.id)).toEqual([
      older.id,
      newer.id,
    ])
  })

  it('keeps a question in Needs you when a comment follows it on the issue', () => {
    const threads = groupInboxItems([
      item('waiting_for_input', { issue_id: 'issue-1' }),
      item('new_comment', { issue_id: 'issue-1' }),
    ])
    expect(needsYouSections(threads)[0]?.group).toBe('questions')
    expect(updateThreads(threads)).toEqual([])
  })
})
