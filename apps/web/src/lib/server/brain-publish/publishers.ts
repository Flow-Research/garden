import { TaggedError } from 'better-result'
import { DateTime, Effect } from 'effect'
import { ItemId, Kind, WorkspaceId } from '@garden/brain/domain'
import { WriteConflict } from '@garden/brain/errors'
import type { ScopeViewer } from '@garden/brain/domain/scope'
import type { BrainShape } from '@garden/brain/services/brain'
import type { Db, schema } from '@/lib/server/db'
import { checkDecisionLinks, readProposalSource } from './decision-source'

type Row = typeof schema.brainWriteProposal.$inferSelect
type Destination = Exclude<Row['proposalType'], 'knowledge'>
type Proposal<K extends string> = Omit<Row, 'proposalType'> & {
  proposalType: K
}
type Source = Effect.Success<ReturnType<typeof readProposalSource>>
type Review<K extends string> = {
  db: Db
  brain: BrainShape
  viewer: ScopeViewer
  proposal: Proposal<K>
}
type Approval<K extends string> = Review<K> & {
  operationKey: string
  approvedVersion: number
  decidedBy: string
  decidedAt: Date
}

/** Only the conditional final write indexes the claim with its human approval. */
export const decisionWasPublished = (brain: BrainShape, proposal: Row) =>
  brain
    .readNoteByCanonicalKey({
      tenantId: WorkspaceId.make(proposal.workspaceId),
      type: 'decision',
      key: proposal.id,
      canonicalType: 'brain_write_proposal',
    })
    .pipe(
      Effect.map((item) =>
        Boolean(
          item?.indexed &&
          item.body === proposal.claim &&
          item.origin.actor._tag === 'Human' &&
          item.origin.actor.userId === proposal.decidedBy &&
          DateTime.toEpochMillis(item.origin.at) ===
            proposal.decidedAt?.getTime(),
        ),
      ),
      Effect.mapError(
        () =>
          new WriteConflict({ message: 'Decision publication is unconfirmed' }),
      ),
    )

/** A corrected decision must go back to its reviewer before publication. */
export class DeletedDecisionLinks extends TaggedError('DeletedDecisionLinks')<{
  links: NonNullable<Row['links']>
}>() {}

// A reviewer-scoped read cannot distinguish missing access from deletion.
// Only a confirmed absence in this workspace can remove a link from a draft.
const checkForDeletion =
  (brain: BrainShape, proposal: Row) => (error: unknown) =>
    Effect.gen(function* () {
      if (!proposal.links || proposal.status !== 'approved')
        return yield* Effect.fail(error)
      const links = { ...proposal.links }
      const tenantId = WorkspaceId.make(proposal.workspaceId)
      for (const field of ['decidedByItemId', 'aboutProjectItemId'] as const) {
        const id = links[field]
        if (id && (yield* brain.read(ItemId.make(id), tenantId, null)) === null)
          links[field] = null
      }
      if (
        links.decidedByItemId !== proposal.links.decidedByItemId ||
        links.aboutProjectItemId !== proposal.links.aboutProjectItemId
      )
        return yield* Effect.fail(new DeletedDecisionLinks({ links }))
      return yield* Effect.fail(error)
    })

/** Each destination owns its permissions and writes. Review, evidence and job leases are shared. */
export type PublisherRegistry<K extends string = Destination> = {
  [P in K]: {
    validate: (
      input: Review<P> & { source: Source },
    ) => Effect.Effect<unknown, unknown>
    publish: (
      input: Approval<P> & { source: Source },
    ) => Effect.Effect<void, unknown>
  }
}

/** Every meeting proposal type in storage must supply a publisher. */
export const publishers: PublisherRegistry = {
  decision: {
    validate: ({ brain, proposal, viewer }) =>
      checkDecisionLinks(brain, proposal, viewer).pipe(
        Effect.catch(checkForDeletion(brain, proposal)),
      ),
    publish: ({ brain, proposal, source, decidedBy, decidedAt }) =>
      Effect.gen(function* () {
        if (!source.meeting.revision)
          return yield* Effect.fail(
            new Error('Meeting revision is unavailable'),
          )
        const tenantId = WorkspaceId.make(proposal.workspaceId)
        const actor = { _tag: 'Human' as const, userId: decidedBy }
        const identity = {
          tenantId,
          kind: Kind.make('decision'),
          type: 'decision' as const,
          canonical: { type: 'brain_write_proposal', value: proposal.id },
        }
        // A retry reuses the linked node. The claim is written only by the
        // conditional final write, so a failed attempt needs no destructive cleanup.
        const decision = yield* brain.addItem(
          {
            ...identity,
            label: '',
            scope: { kind: 'user', userId: decidedBy },
            origin: { actor, at: DateTime.makeUnsafe(decidedAt) },
          },
          'return',
        )
        const decidedByItemId = proposal.links?.decidedByItemId ?? null
        const aboutProjectItemId = proposal.links?.aboutProjectItemId ?? null
        for (const [edge, target] of [
          ['DECIDED_IN', source.meeting.id],
          ['DECIDED_BY', decidedByItemId],
          ['ABOUT', aboutProjectItemId],
        ] as const) {
          if (target === null) continue
          yield* brain
            .linkItems({
              tenantId,
              from: decision.id,
              to: ItemId.make(target),
              edge,
              actor,
            })
            .pipe(Effect.catch(checkForDeletion(brain, proposal)))
        }
        yield* brain
          .addText({
            ...identity,
            actor,
            scope: source.scope,
            body: proposal.claim,
            label: proposal.claim.slice(0, 80),
            publishDecision: {
              id: decision.id,
              approvedAt: decidedAt,
              meetingId: source.meeting.id,
              meetingRevision: source.meeting.revision,
              documentId: source.document.id,
              documentRevision: source.documentRevision,
              decidedByItemId,
              aboutProjectItemId,
            },
          })
          .pipe(
            Effect.catch((error) =>
              decisionWasPublished(brain, proposal).pipe(
                Effect.flatMap((saved) =>
                  saved
                    ? Effect.void
                    : checkForDeletion(brain, proposal)(error),
                ),
              ),
            ),
          )
      }),
  },
}

/** Recheck the approved version, audience and destination before any external write. */
export function dispatchPublication<K extends string>(
  registry: PublisherRegistry<K>,
  input: Approval<NoInfer<K>>,
) {
  return Effect.gen(function* () {
    const { proposal, brain, viewer, approvedVersion, decidedBy, decidedAt } =
      input
    const publisher = registry[proposal.proposalType]
    if (
      !publisher ||
      proposal.status !== 'approved' ||
      proposal.reviewVersion !== approvedVersion ||
      proposal.approvedVersion !== approvedVersion ||
      proposal.decidedBy !== decidedBy ||
      viewer.userId !== decidedBy ||
      proposal.decidedAt?.getTime() !== decidedAt.getTime()
    )
      return yield* Effect.fail(new Error('Approval is unavailable'))
    const source = yield* readProposalSource(input.db, brain, proposal, viewer)
    const context = { ...input, source }
    yield* publisher.validate(context)
    yield* publisher.publish(context)
  })
}
