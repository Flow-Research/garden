import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadBrainViewerTeamIds } from '../brain-viewer.js'
import * as schema from '../schema/index.js'
import { startTestDb, type TestDb } from '../testing/container.js'

let testDb: TestDb

beforeAll(async () => {
  testDb = await startTestDb()
}, 120_000)

afterAll(async () => {
  await testDb?.cleanup()
})

async function seedUser(name: string) {
  const id = randomUUID()
  await testDb.db
    .insert(schema.user)
    .values({ id, email: `${id}@example.com`, name })
  return id
}

async function seedWorkspace() {
  const id = randomUUID()
  await testDb.db
    .insert(schema.organization)
    .values({ id, name: 'Viewer workspace', slug: `viewer-${id}` })
  return id
}

async function addMember(
  workspaceId: string,
  userId: string,
  role: 'owner' | 'admin' | 'member',
) {
  await testDb.db
    .insert(schema.member)
    .values({ organizationId: workspaceId, userId, role })
}

async function addTeam(
  workspaceId: string,
  ownerUserId: string,
  name: string,
  memberUserIds: readonly string[],
) {
  const teamId = randomUUID()
  await testDb.db.insert(schema.team).values({
    id: teamId,
    workspaceId,
    name,
    ownerUserId,
    createdBy: ownerUserId,
  })
  for (const userId of memberUserIds) {
    await testDb.db.insert(schema.teamMember).values({
      teamId,
      workspaceId,
      userId,
      createdBy: ownerUserId,
    })
  }
  return teamId
}

describe('loadBrainViewerTeamIds', () => {
  it('matches team issue visibility for each workspace role', async () => {
    const owner = await seedUser('Owner')
    const admin = await seedUser('Admin')
    const member = await seedUser('Member')
    const outsider = await seedUser('Outsider')
    const workspaceId = await seedWorkspace()
    const otherWorkspaceId = await seedWorkspace()
    await addMember(workspaceId, owner, 'owner')
    await addMember(workspaceId, admin, 'admin')
    await addMember(workspaceId, member, 'member')
    await addMember(otherWorkspaceId, owner, 'owner')

    const payments = await addTeam(workspaceId, owner, 'Payments', [
      owner,
      member,
    ])
    const billing = await addTeam(workspaceId, owner, 'Billing', [owner])
    await addTeam(otherWorkspaceId, owner, 'Elsewhere', [owner])

    const load = (userId: string) =>
      loadBrainViewerTeamIds(testDb.db, { workspaceId, userId })

    expect([...(await load(owner))].sort()).toEqual(
      [payments, billing].sort(),
    )
    expect([...(await load(admin))].sort()).toEqual(
      [payments, billing].sort(),
    )
    expect(await load(member)).toEqual([payments])
    expect(await load(outsider)).toEqual([])
  })

  it('ignores team rows left behind after workspace removal', async () => {
    const owner = await seedUser('Owner')
    const former = await seedUser('Former member')
    const workspaceId = await seedWorkspace()
    await addMember(workspaceId, owner, 'owner')
    await addTeam(workspaceId, owner, 'Payments', [owner, former])

    expect(
      await loadBrainViewerTeamIds(testDb.db, {
        workspaceId,
        userId: former,
      }),
    ).toEqual([])
  })
})
