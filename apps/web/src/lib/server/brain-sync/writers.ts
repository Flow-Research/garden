import {
  ItemId,
  Kind,
  type BrainItem,
  type NewBrainItem,
  type WorkspaceId,
} from '@garden/brain/domain'
import { orgScope, teamScope } from '@garden/brain/domain/scope'
import type { HelixError, WriteConflict } from '@garden/brain/errors'
import type { BrainShape } from '@garden/brain/services/brain'
import { personSourceKey } from '@garden/brain/services/person'
import {
  issue,
  project,
  team,
  teamMember,
  type BrainSyncKind,
} from '@garden/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { DateTime, Effect, Exit, Schema } from 'effect'
import {
  type BrainPersonDatabaseError,
  writeBrainPerson,
} from '../brain-person'
import type { Db } from '../db'

/** Reports a failure to lock, read, or commit a Brain sync transaction. */
export class BrainSyncDatabaseError extends Schema.TaggedError<BrainSyncDatabaseError>()(
  'BrainSyncDatabaseError',
  { message: Schema.String, cause: Schema.Defect() },
) {}

export type BrainSyncWriteError =
  | HelixError
  | WriteConflict
  | BrainSyncDatabaseError
  | BrainPersonDatabaseError

/** A link the writer left out because its target can never exist. */
export type SkippedLink = {
  readonly edge: 'ASSIGNED_TO' | 'SUBTASK_OF'
  readonly target: string
  readonly reason: 'assignee_not_member' | 'parent_outside_workspace'
}

export type BrainSyncWriteOutcome =
  | { readonly kind: 'written'; readonly skippedLinks: readonly SkippedLink[] }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'skipped'; readonly reason: 'no_person_copy' }

/** Timings the drainer logs as `pg_hold_ms` and `helix_ms`. */
export type BrainSyncTimings = { pgHoldMs: number; helixMs: number }

export type BrainSyncWriteInput = {
  readonly db: Db
  readonly brain: BrainShape
  readonly workspaceId: WorkspaceId
  readonly entityId: string
  readonly timings: BrainSyncTimings
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

/** Canonical Note keys owned by the Brain sync (`RESERVED_NOTE_KEY_PREFIXES`). */
export const brainSyncKey = {
  team: (id: string) => `team:${id}`,
  task: (id: string) => `task:${id}`,
  project: (id: string) => `project:${id}`,
}

const written = (
  skippedLinks: readonly SkippedLink[] = [],
): BrainSyncWriteOutcome => ({ kind: 'written', skippedLinks })

const readRows = <A>(what: string, query: () => Promise<A>) =>
  Effect.tryPromise({
    try: query,
    catch: (cause) =>
      new BrainSyncDatabaseError({ message: `Failed to read ${what}.`, cause }),
  })

/** A Brain copy whose advisory lock a writer takes. */
type LockTarget = { readonly kind: BrainSyncKind; readonly id: string }

const lockKey = (workspaceId: string, target: LockTarget) =>
  JSON.stringify(['garden.brain-sync', workspaceId, target.kind, target.id])

const takeLock = (tx: Tx, key: string) =>
  readRows('the Brain sync lock', () =>
    tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`),
  )

/**
 * Takes the advisory lock that keeps one writer per Brain copy at a time.
 * Returns at once when this transaction already holds it.
 */
const lockCopy = (
  tx: Tx,
  workspaceId: string,
  kind: BrainSyncKind,
  id: string,
) => takeLock(tx, lockKey(workspaceId, { kind, id }))

/**
 * Takes every lock in sorted key order, so two writers that need the same
 * locks never wait on each other in a cycle (Postgres `40P01`).
 */
const lockInOrder = (
  tx: Tx,
  workspaceId: string,
  targets: readonly LockTarget[],
) =>
  Effect.forEach(
    [...new Set(targets.map((target) => lockKey(workspaceId, target)))].sort(),
    (key) => takeLock(tx, key),
    { discard: true },
  )

const noRelatedLocks = () => Effect.succeed([])

/**
 * Runs one writer inside a Postgres transaction that holds the entity's
 * advisory lock, and the locks of the copies it links to, while Helix
 * answers, as `writeBrainPerson` does. The Helix `source_key` index allows
 * duplicates, so the lock is what prevents two writers from creating the same
 * copy. `related` reads the link targets before any lock is held; `body`
 * reads them again under the locks. A row that moves between the two reads
 * makes `ensureCopy` lock its new target out of order; Postgres reports any
 * resulting deadlock and the note retries.
 */
const inLockedTransaction = <A>(
  input: BrainSyncWriteInput,
  kind: BrainSyncKind,
  related: (
    tx: Tx,
  ) => Effect.Effect<readonly LockTarget[], BrainSyncDatabaseError>,
  body: (tx: Tx) => Effect.Effect<A, BrainSyncWriteError>,
) =>
  Effect.gen(function* () {
    const startedAt = performance.now()
    const exit = yield* Effect.ensuring(
      Effect.tryPromise({
        try: () =>
          input.db.transaction<Exit.Exit<A, BrainSyncWriteError>>(
            async (tx) => {
              const helixStartedAt = performance.now()
              const result = await Effect.runPromiseExit(
                related(tx).pipe(
                  Effect.flatMap((targets) =>
                    lockInOrder(tx, input.workspaceId, [
                      { kind, id: input.entityId },
                      ...targets,
                    ]),
                  ),
                  Effect.andThen(() => body(tx)),
                ),
              )
              input.timings.helixMs += performance.now() - helixStartedAt
              return result
            },
          ),
        catch: (cause) =>
          new BrainSyncDatabaseError({
            message: 'Failed to complete the Brain sync transaction.',
            cause,
          }),
      }),
      Effect.sync(() => {
        input.timings.pgHoldMs += performance.now() - startedAt
      }),
    )
    return yield* exit
  })

/**
 * Makes the copy's outgoing links of one edge type equal `wanted`. Reads the
 * current links first so a repeated run changes nothing.
 */
const setLinks = (
  brain: BrainShape,
  tenantId: WorkspaceId,
  from: BrainItem,
  edge: string,
  wanted: readonly ItemId[],
) =>
  Effect.gen(function* () {
    const neighborhood = yield* brain.neighborhood({
      tenantId,
      itemId: from.id,
      edge,
      direction: 'outgoing',
      viewer: null,
    })
    const current = new Set(
      neighborhood.edges
        .filter((link) => link.from === from.id && link.edge === edge)
        .map((link) => link.to),
    )
    const wantedSet = new Set(wanted)
    yield* Effect.forEach(
      [...current].filter((to) => !wantedSet.has(to)),
      (to) => brain.unlinkItems({ tenantId, from: from.id, to, edge }),
      { discard: true },
    )
    yield* Effect.forEach(
      [...wantedSet].filter((to) => !current.has(to)),
      (to) =>
        brain.linkItems({
          tenantId,
          from: from.id,
          to,
          edge,
          actor: from.origin.actor,
        }),
      { discard: true },
    )
  })

type TeamRow = {
  id: string
  name: string
  description: string | null
  createdBy: string
}

const teamItem = (
  workspaceId: WorkspaceId,
  row: TeamRow,
  at: DateTime.Utc,
): NewBrainItem => ({
  tenantId: workspaceId,
  kind: Kind.make('note'),
  type: 'team',
  label: row.name,
  body: row.description ?? '',
  canonical: { type: 'team', value: brainSyncKey.team(row.id) },
  scope: teamScope(row.id),
  origin: { actor: { _tag: 'Human', userId: row.createdBy }, at },
})

const readTeam = (tx: Tx, workspaceId: string, teamId: string) =>
  readRows('the team', () =>
    tx
      .select({
        id: team.id,
        name: team.name,
        description: team.description,
        createdBy: team.createdBy,
      })
      .from(team)
      .where(and(eq(team.id, teamId), eq(team.workspaceId, workspaceId))),
  ).pipe(Effect.map(([row]) => row))

type IssueRow = {
  id: string
  title: string
  description: string | null
  status: string | null
  assigneeType: string | null
  assigneeId: string | null
  teamId: string | null
  parentId: string | null
  projectId: string | null
  createdBy: string
}

const taskItem = (
  workspaceId: WorkspaceId,
  row: IssueRow,
  at: DateTime.Utc,
): NewBrainItem => ({
  tenantId: workspaceId,
  kind: Kind.make('note'),
  type: 'task',
  label: row.title,
  body: row.description ?? '',
  canonical: { type: 'task', value: brainSyncKey.task(row.id) },
  scope: row.teamId === null ? orgScope() : teamScope(row.teamId),
  ...(row.status === null ? {} : { taskStatus: row.status }),
  ...(row.assigneeType === 'agent' && row.assigneeId !== null
    ? { assigneeAgentId: row.assigneeId }
    : {}),
  origin: { actor: { _tag: 'Human', userId: row.createdBy }, at },
})

const readIssue = (tx: Tx, workspaceId: string, issueId: string) =>
  readRows('the issue', () =>
    tx
      .select({
        id: issue.id,
        title: issue.title,
        description: issue.description,
        status: issue.status,
        assigneeType: issue.assigneeType,
        assigneeId: issue.assigneeId,
        teamId: issue.teamId,
        parentId: issue.parentId,
        projectId: issue.projectId,
        createdBy: issue.createdBy,
      })
      .from(issue)
      .where(and(eq(issue.id, issueId), eq(issue.workspaceId, workspaceId))),
  ).pipe(Effect.map(([row]): IssueRow | undefined => row))

type ProjectRow = { id: string; title: string; description: string | null }

/**
 * `project` has no creator column, so a Project copy's origin names the sync
 * itself rather than a person.
 */
const PROJECT_SYNC_ACTOR = {
  _tag: 'Human',
  userId: 'garden:brain-sync',
} as const

const projectItem = (
  workspaceId: WorkspaceId,
  row: ProjectRow,
  at: DateTime.Utc,
): NewBrainItem => ({
  tenantId: workspaceId,
  kind: Kind.make('note'),
  type: 'project',
  label: row.title,
  body: row.description ?? '',
  canonical: { type: 'project', value: brainSyncKey.project(row.id) },
  scope: orgScope(),
  origin: { actor: PROJECT_SYNC_ACTOR, at },
})

const readProject = (tx: Tx, workspaceId: string, projectId: string) =>
  readRows('the project', () =>
    tx
      .select({
        id: project.id,
        title: project.title,
        description: project.description,
      })
      .from(project)
      .where(
        and(eq(project.id, projectId), eq(project.workspaceId, workspaceId)),
      ),
  ).pipe(Effect.map(([row]): ProjectRow | undefined => row))

/**
 * Returns the copy a link points at, writing it from Postgres first when it
 * does not exist yet. The caller's transaction normally holds the target's
 * lock already; `'return'` leaves an existing copy untouched.
 */
const ensureCopy = <Row>(
  tx: Tx,
  brain: BrainShape,
  workspaceId: WorkspaceId,
  kind: 'team' | 'task' | 'project',
  id: string,
  read: (
    tx: Tx,
    workspaceId: string,
    id: string,
  ) => Effect.Effect<Row | undefined, BrainSyncDatabaseError>,
  toItem: (
    workspaceId: WorkspaceId,
    row: Row,
    at: DateTime.Utc,
  ) => NewBrainItem,
) =>
  Effect.gen(function* () {
    yield* lockCopy(tx, workspaceId, kind, id)
    const row = yield* read(tx, workspaceId, id)
    if (row === undefined) return undefined
    const at = yield* DateTime.now
    const item = yield* brain.addItem(toItem(workspaceId, row, at), 'return')
    return item.id
  })

/** Writes or deletes one Team copy from its current Postgres row. */
export const writeBrainTeam = Effect.fn('BrainSync.writeTeam')(function* (
  input: BrainSyncWriteInput,
) {
  const { brain, workspaceId, entityId } = input
  return yield* inLockedTransaction(input, 'team', noRelatedLocks, (tx) =>
    Effect.gen(function* () {
      const row = yield* readTeam(tx, workspaceId, entityId)
      if (row === undefined) {
        yield* brain.deleteItemByKey({
          tenantId: workspaceId,
          canonicalValue: brainSyncKey.team(entityId),
        })
        return { kind: 'deleted' } as const
      }
      const at = yield* DateTime.now
      yield* brain.addItem(teamItem(workspaceId, row, at), 'update')
      return written()
    }),
  )
})

/** Writes or deletes one Project copy from its current Postgres row. */
export const writeBrainProject = Effect.fn('BrainSync.writeProject')(function* (
  input: BrainSyncWriteInput,
) {
  const { brain, workspaceId, entityId } = input
  return yield* inLockedTransaction(input, 'project', noRelatedLocks, (tx) =>
    Effect.gen(function* () {
      const row = yield* readProject(tx, workspaceId, entityId)
      if (row === undefined) {
        yield* brain.deleteItemByKey({
          tenantId: workspaceId,
          canonicalValue: brainSyncKey.project(entityId),
        })
        return { kind: 'deleted' } as const
      }
      const at = yield* DateTime.now
      yield* brain.addItem(projectItem(workspaceId, row, at), 'update')
      return written()
    }),
  )
})

/**
 * Writes or deletes one Task copy and sets its `BELONGS_TO`, `ASSIGNED_TO`,
 * `SUBTASK_OF` and `PART_OF` links by comparison.
 */
export const writeBrainTask = Effect.fn('BrainSync.writeTask')(function* (
  input: BrainSyncWriteInput,
) {
  const { db, brain, workspaceId, entityId } = input
  return yield* inLockedTransaction(
    input,
    'task',
    (tx) =>
      readIssue(tx, workspaceId, entityId).pipe(
        Effect.map((row): LockTarget[] =>
          row === undefined
            ? []
            : [
                ...(row.teamId === null
                  ? []
                  : [{ kind: 'team' as const, id: row.teamId }]),
                ...(row.parentId === null
                  ? []
                  : [{ kind: 'task' as const, id: row.parentId }]),
                ...(row.projectId === null
                  ? []
                  : [{ kind: 'project' as const, id: row.projectId }]),
              ],
        ),
      ),
    (tx) =>
      Effect.gen(function* () {
        const row = yield* readIssue(tx, workspaceId, entityId)
        if (row === undefined) {
          yield* brain.deleteItemByKey({
            tenantId: workspaceId,
            canonicalValue: brainSyncKey.task(entityId),
          })
          return { kind: 'deleted' } as const
        }
        const at = yield* DateTime.now
        const task = yield* brain.addItem(
          taskItem(workspaceId, row, at),
          'update',
        )
        const skippedLinks: SkippedLink[] = []

        const teamCopy =
          row.teamId === null
            ? undefined
            : yield* ensureCopy(
                tx,
                brain,
                workspaceId,
                'team',
                row.teamId,
                readTeam,
                teamItem,
              )
        yield* setLinks(
          brain,
          workspaceId,
          task,
          'BELONGS_TO',
          teamCopy === undefined ? [] : [teamCopy],
        )

        // The Person writer runs in its own transaction, so it needs a second
        // pooled connection while this one is held.
        const assignee =
          row.assigneeType === 'user' && row.assigneeId !== null
            ? yield* writeBrainPerson({
                db,
                brain,
                workspaceId,
                userId: row.assigneeId,
              })
            : undefined
        if (row.assigneeId !== null && assignee?.kind === 'not_member') {
          skippedLinks.push({
            edge: 'ASSIGNED_TO',
            target: row.assigneeId,
            reason: 'assignee_not_member',
          })
        }
        yield* setLinks(
          brain,
          workspaceId,
          task,
          'ASSIGNED_TO',
          assignee?.kind === 'written' ? [assignee.person.id] : [],
        )

        const parentCopy =
          row.parentId === null
            ? undefined
            : yield* ensureCopy(
                tx,
                brain,
                workspaceId,
                'task',
                row.parentId,
                readIssue,
                taskItem,
              )
        if (row.parentId !== null && parentCopy === undefined) {
          skippedLinks.push({
            edge: 'SUBTASK_OF',
            target: row.parentId,
            reason: 'parent_outside_workspace',
          })
        }
        yield* setLinks(
          brain,
          workspaceId,
          task,
          'SUBTASK_OF',
          parentCopy === undefined ? [] : [parentCopy],
        )

        const projectCopy =
          row.projectId === null
            ? undefined
            : yield* ensureCopy(
                tx,
                brain,
                workspaceId,
                'project',
                row.projectId,
                readProject,
                projectItem,
              )
        yield* setLinks(
          brain,
          workspaceId,
          task,
          'PART_OF',
          projectCopy === undefined ? [] : [projectCopy],
        )

        return written(skippedLinks)
      }),
  )
})

/**
 * Writes one Person through `writeBrainPerson` and sets its `MEMBER_OF` links.
 * A user who left the workspace keeps their Person copy with no `MEMBER_OF`.
 */
export const writeBrainSyncPerson = Effect.fn('BrainSync.writePerson')(
  function* (input: BrainSyncWriteInput) {
    const { db, brain, workspaceId, entityId } = input
    const personStartedAt = performance.now()
    const outcome = yield* Effect.ensuring(
      writeBrainPerson({
        db,
        brain,
        workspaceId,
        userId: entityId,
      }),
      Effect.sync(() => {
        const elapsed = performance.now() - personStartedAt
        input.timings.pgHoldMs += elapsed
        input.timings.helixMs += elapsed
      }),
    )
    const person =
      outcome.kind === 'written'
        ? outcome.person
        : yield* brain.readNoteByCanonicalKey({
            tenantId: workspaceId,
            key: personSourceKey(entityId),
            type: 'person',
          })
    if (person === null) {
      return { kind: 'skipped', reason: 'no_person_copy' } as const
    }
    // A user who left the workspace links to no team.
    const readTeamIds = (tx: Tx) =>
      outcome.kind === 'written'
        ? readRows('the team memberships', () =>
            tx
              .select({ teamId: teamMember.teamId })
              .from(teamMember)
              .where(
                and(
                  eq(teamMember.workspaceId, workspaceId),
                  eq(teamMember.userId, entityId),
                ),
              ),
          ).pipe(Effect.map((rows) => rows.map((row) => row.teamId)))
        : Effect.succeed([])
    return yield* inLockedTransaction(
      input,
      'person',
      (tx) =>
        readTeamIds(tx).pipe(
          Effect.map((teamIds) =>
            teamIds.map((id): LockTarget => ({ kind: 'team', id })),
          ),
        ),
      (tx) =>
        Effect.gen(function* () {
          const teamIds = yield* readTeamIds(tx)
          const teamCopies = yield* Effect.forEach(teamIds, (teamId) =>
            ensureCopy(
              tx,
              brain,
              workspaceId,
              'team',
              teamId,
              readTeam,
              teamItem,
            ),
          )
          yield* setLinks(
            brain,
            workspaceId,
            person,
            'MEMBER_OF',
            teamCopies.filter((id): id is ItemId => id !== undefined),
          )
          return written()
        }),
    )
  },
)

/** The writer for each outbox kind. */
export const brainSyncWriters: Record<
  BrainSyncKind,
  (
    input: BrainSyncWriteInput,
  ) => Effect.Effect<BrainSyncWriteOutcome, BrainSyncWriteError>
> = {
  person: writeBrainSyncPerson,
  team: writeBrainTeam,
  task: writeBrainTask,
  project: writeBrainProject,
}
