import { DateTime, Effect } from 'effect'
import { ItemId, type BrainItem, type WorkspaceId } from '@garden/brain/domain'
import type { ScopeViewer } from '@garden/brain/domain/scope'
import type { BrainShape } from '@garden/brain/services/brain'

/** Meetings and notes Documents followed per search, taken in rank order. */
export const MAX_LINK_SOURCES = 4
/** Matches `MAX_SEARCH_K`, so linked Decisions never outnumber a full page of hits. */
export const MAX_LINKED_DECISIONS = 8
const MAX_LINKED_BODY_CHARS = 1_000

export type LinkedDecision = {
  id: string
  label: string
  body?: string
  meeting: { id: string; label: string; occurredAt?: string }
}

type Hit = { item: Pick<BrainItem, 'id' | 'type'> }
type Input = {
  brain: Pick<BrainShape, 'neighborhood'>
  tenantId: WorkspaceId
  viewer: ScopeViewer
  hits: readonly Hit[]
}

/**
 * Reads the items linked into `itemId` by `edge`, as the viewer sees them.
 * `neighborhood` drops hidden items and their edges, and fails on a hidden
 * root exactly as on a missing one, so a skipped lookup reveals nothing.
 */
const linkedInto = (
  input: Input,
  itemId: string,
  edge: 'HAS_NOTES' | 'DECIDED_IN',
) =>
  input.brain
    .neighborhood({
      tenantId: input.tenantId,
      itemId: ItemId.make(itemId),
      edge,
      direction: 'incoming',
      viewer: input.viewer,
    })
    .pipe(
      Effect.map(({ items, edges }) => ({
        root: items.find((item) => item.id === itemId),
        linked: items.filter((item) =>
          edges.some(
            (link) =>
              link.edge === edge && link.from === item.id && link.to === itemId,
          ),
        ),
      })),
      Effect.catch((error) =>
        Effect.logWarning('brain_search linked lookup failed', {
          itemId,
          edge,
          error: String(error),
        }).pipe(Effect.as({ root: undefined, linked: [] as BrainItem[] })),
      ),
    )

const toLinkedDecision = (
  decision: BrainItem,
  meeting: BrainItem,
): LinkedDecision => ({
  id: decision.id,
  label: decision.label,
  ...(decision.body === undefined
    ? {}
    : { body: decision.body.slice(0, MAX_LINKED_BODY_CHARS) }),
  meeting: {
    id: meeting.id,
    label: meeting.label,
    ...(meeting.occurredAt === undefined
      ? {}
      : { occurredAt: DateTime.formatIso(meeting.occurredAt) }),
  },
})

/**
 * A Decision's text names what was decided, not the meeting, so searching for
 * the meeting never matches it. This follows the graph instead: a Meeting hit
 * to its Decisions (`DECIDED_IN`), and a notes Document hit through
 * `HAS_NOTES` to its Meetings first. Each Decision carries its Meeting's
 * current title and date. A failed lookup is logged and skipped, so the
 * search itself never fails here.
 */
export const linkedDecisions = Effect.fn('BrainTools.linkedDecisions')(
  function* (input: Input) {
    const sources = input.hits
      .filter(({ item }) => item.type === 'meeting' || item.type === 'document')
      .slice(0, MAX_LINK_SOURCES)
    const viaNotes = yield* Effect.forEach(
      sources.filter(({ item }) => item.type === 'document'),
      ({ item }) => linkedInto(input, item.id, 'HAS_NOTES'),
      { concurrency: 'unbounded' },
    )
    const meetingIds = [
      ...new Set([
        ...sources
          .filter(({ item }) => item.type === 'meeting')
          .map(({ item }) => item.id),
        ...viaNotes.flatMap(({ linked }) =>
          linked.filter((item) => item.type === 'meeting').map((m) => m.id),
        ),
      ]),
    ].slice(0, MAX_LINK_SOURCES)
    const perMeeting = yield* Effect.forEach(
      meetingIds,
      (meetingId) => linkedInto(input, meetingId, 'DECIDED_IN'),
      { concurrency: 'unbounded' },
    )

    const seen = new Set<string>(input.hits.map(({ item }) => item.id))
    const out: LinkedDecision[] = []
    for (const { root, linked } of perMeeting) {
      if (!root) continue
      for (const decision of linked) {
        if (decision.type !== 'decision' || seen.has(decision.id)) continue
        seen.add(decision.id)
        out.push(toLinkedDecision(decision, root))
        if (out.length === MAX_LINKED_DECISIONS) return out
      }
    }
    return out
  },
)
