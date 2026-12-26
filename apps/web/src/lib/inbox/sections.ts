import type { InboxItem, InboxItemType } from '@garden/core/types'
import type { InboxThread } from './threads'

/** What a Needs you item asks of the person, in the order the list shows. */
export const NEEDS_YOU_GROUPS = [
  'questions',
  'approvals',
  'decisions',
  'knowledge',
  'work',
  'notes',
] as const
export type NeedsYouGroup = (typeof NEEDS_YOU_GROUPS)[number]

export const NEEDS_YOU_GROUP_LABELS: Record<NeedsYouGroup, string> = {
  questions: 'Questions for you',
  approvals: 'Actions to approve',
  decisions: 'Decisions to check',
  knowledge: 'Knowledge to check',
  work: 'Work to review',
  notes: 'Notes to share',
}

export type InboxPlace = NeedsYouGroup | 'updates'

/**
 * Where each Inbox item type belongs. Placement is by type, not `severity`:
 * mentions and assigned tasks are `action_required` too, but nothing waits
 * on the person's answer. `satisfies` makes a new type fail the typecheck
 * until someone places it here.
 */
export const INBOX_ITEM_PLACES = {
  waiting_for_input: 'questions',
  agent_blocked: 'questions',
  review_requested: 'approvals',
  brain_proposal: 'decisions',
  wp_review: 'work',
  meeting_approval: 'notes',
  issue_assigned: 'updates',
  unassigned: 'updates',
  assignee_changed: 'updates',
  status_changed: 'updates',
  priority_changed: 'updates',
  due_date_changed: 'updates',
  new_comment: 'updates',
  mentioned: 'updates',
  task_completed: 'updates',
  task_failed: 'updates',
  connector_needed: 'updates',
  agent_completed: 'updates',
  reaction_added: 'updates',
} as const satisfies Record<InboxItemType, InboxPlace>

/** A Brain proposal that is not a decision is knowledge to check. */
export function placeOfItem(item: InboxItem): InboxPlace {
  const place = INBOX_ITEM_PLACES[item.type]
  if (place === 'decisions' && item.details?.proposal_type !== 'decision')
    return 'knowledge'
  return place
}

/**
 * A thread waits on the person when any of its items does, and goes to the
 * first such group in list order: a comment after a question still leaves
 * the question to answer.
 */
export function placeOfThread(thread: InboxThread): InboxPlace {
  let best: InboxPlace = 'updates'
  for (const item of thread.items) {
    const place = placeOfItem(item)
    if (place === 'updates') continue
    if (
      best === 'updates' ||
      NEEDS_YOU_GROUPS.indexOf(place) < NEEDS_YOU_GROUPS.indexOf(best)
    )
      best = place
  }
  return best
}

export type NeedsYouSection = {
  group: NeedsYouGroup
  label: string
  threads: InboxThread[]
}

/** Needs you groups in list order, oldest first inside each, empty ones left out. */
export function needsYouSections(
  threads: readonly InboxThread[],
): NeedsYouSection[] {
  const byGroup = new Map<NeedsYouGroup, InboxThread[]>()
  for (const thread of threads) {
    const place = placeOfThread(thread)
    if (place === 'updates') continue
    byGroup.set(place, [...(byGroup.get(place) ?? []), thread])
  }
  return NEEDS_YOU_GROUPS.flatMap((group) => {
    const grouped = byGroup.get(group)
    if (!grouped) return []
    return [
      {
        group,
        label: NEEDS_YOU_GROUP_LABELS[group],
        threads: [...grouped].sort(
          (a, b) =>
            Date.parse(a.latest.created_at) - Date.parse(b.latest.created_at),
        ),
      },
    ]
  })
}

/** Threads that wait on nobody, newest first as the Inbox shows them today. */
export function updateThreads(threads: readonly InboxThread[]) {
  return threads.filter((thread) => placeOfThread(thread) === 'updates')
}

/**
 * Everything waiting for an answer, read or unread. The sidebar badge, the
 * Home page and the Needs you tab all show this one number.
 */
export function needsYouCount(threads: readonly InboxThread[]) {
  return threads.filter((thread) => placeOfThread(thread) !== 'updates').length
}

/** Zero for every group, to fill in from counts. */
export const emptyNeedsYouGroups = (): Record<NeedsYouGroup, number> => ({
  questions: 0,
  approvals: 0,
  decisions: 0,
  knowledge: 0,
  work: 0,
  notes: 0,
})
