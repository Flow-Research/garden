import { randomUUID } from 'node:crypto'
import { WorkspaceId } from '@garden/brain/domain'
import { LABELS, PROPS, SOURCE_KEY_PROP } from '@garden/brain/helix'
import { Brain } from '@garden/brain/services/brain'
import { personSourceKey } from '@garden/brain/services/person'
import { makeWorkerBrainLive } from '@garden/brain/services/worker'
import { member, organization, user } from '@garden/db/schema'
import { withTestDb } from '@garden/db/testing'
import { eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { expect, it } from 'vitest'
import { writeBrainPerson } from './brain-person'

const helixUrl = 'http://localhost:6968'

// Reading all matching rows directly lets the test detect duplicate nodes.
async function findPersonRows(workspaceId: WorkspaceId, userId: string) {
  const equals = (property: string, value: string) => ({
    eq: { left: { property }, right: { constant: { string: value } } },
  })
  const predicate = {
    and: {
      predicates: [
        equals('$label', LABELS.Note),
        equals(PROPS.tenantId, workspaceId),
        equals(SOURCE_KEY_PROP, personSourceKey(userId)),
      ],
    },
  }
  const root = {
    value_map: {
      input: { nodes_where: { predicate } },
      properties: [PROPS.label],
    },
  }
  const response = await fetch(`${helixUrl}/v2/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      request_type: 'read',
      query_name: 'brain.test_person_source_key',
      query: {
        read: {
          entries: [{ query: { name: 'people', root } }],
          returns: ['people'],
        },
      },
    }),
  })
  if (!response.ok) {
    throw new Error(
      `Helix query failed (${response.status}): ${await response.text()}`,
    )
  }
  const result: unknown = await response.json()
  return result
}

it.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'serializes Person writes, checks workspace membership, and refreshes the name',
  async () => {
    await withTestDb(async ({ db }) => {
      const workspaceId = WorkspaceId.make(randomUUID())
      const otherWorkspaceId = randomUUID()
      const userId = randomUUID()
      const nonMemberId = randomUUID()
      await db.insert(organization).values([
        { id: workspaceId, name: 'Workspace', slug: workspaceId },
        {
          id: otherWorkspaceId,
          name: 'Other workspace',
          slug: otherWorkspaceId,
        },
      ])
      await db.insert(user).values([
        { id: userId, name: 'Original name', email: `${userId}@example.test` },
        {
          id: nonMemberId,
          name: 'Other user',
          email: `${nonMemberId}@example.test`,
        },
      ])
      await db.insert(member).values([
        { organizationId: workspaceId, userId },
        { organizationId: otherWorkspaceId, userId: nonMemberId },
      ])

      const brain = await Effect.runPromise(
        Brain.pipe(
          Effect.provide(
            makeWorkerBrainLive({
              baseUrl: helixUrl,
              ai: { run: () => Promise.reject(new Error('unused embeddings')) },
              files: { get: () => Promise.reject(new Error('unused files')) },
            }),
          ),
        ),
      )
      const writePerson = (id: string) =>
        Effect.runPromise(
          writeBrainPerson({ db, brain, workspaceId, userId: id }),
        )

      const writes = await Promise.all(
        Array.from({ length: 5 }, () => writePerson(userId)),
      )
      expect(writes.map((outcome) => outcome.kind)).toEqual([
        'written',
        'written',
        'written',
        'written',
        'written',
      ])
      await expect(findPersonRows(workspaceId, userId)).resolves.toEqual({
        people: [{ label: 'Original name' }],
      })

      await expect(writePerson(nonMemberId)).resolves.toEqual({
        kind: 'not_member',
      })
      await expect(findPersonRows(workspaceId, nonMemberId)).resolves.toEqual({
        people: [],
      })

      await db
        .update(user)
        .set({ name: 'Updated name' })
        .where(eq(user.id, userId))
      await expect(writePerson(userId)).resolves.toEqual({
        kind: 'written',
        person: expect.objectContaining({ label: 'Updated name' }),
      })
      await expect(findPersonRows(workspaceId, userId)).resolves.toEqual({
        people: [{ label: 'Updated name' }],
      })
    })
  },
)
