import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { createBetterAuth } from '@/lib/auth/instance'
import { MAX_TEAMMATES } from '@/lib/workspace-seats'
import { requireReturnedRow } from './db'

vi.mock('@/lib/server/capability-sync', () => ({
  syncCapabilities: vi.fn(async () => ({ isErr: () => false })),
}))

const TEST_DB_HOOK_TIMEOUT_MS = 120_000

type Auth = ReturnType<typeof createBetterAuth>

async function signUp(auth: Auth, email: string) {
  const result = (await auth.api.signUpEmail({
    body: { name: 'Test User', email, password: 'correct-horse-9' },
    returnHeaders: true,
  })) as { headers: Headers; response: { user: { id: string } } }
  const cookie = result.headers
    .getSetCookie()
    .map((entry) => entry.split(';')[0])
    .join('; ')
  return { headers: new Headers({ cookie }), userId: result.response.user.id }
}

describe('workspace seat limit (integration)', () => {
  let testDb: TestDb
  let auth: Auth

  beforeAll(async () => {
    testDb = await startTestDb()
    auth = createBetterAuth(testDb.db, {
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      BETTER_AUTH_URL: 'http://localhost:3000',
      RESEND_API_KEY: undefined,
    } as Parameters<typeof createBetterAuth>[1])
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  async function workspaceWithOwner() {
    const suffix = randomUUID()
    const owner = await signUp(auth, `owner-${suffix}@example.com`)
    const org = requireReturnedRow(
      await testDb.db
        .insert(schema.organization)
        .values({ name: 'Acme', slug: `acme-${suffix}` })
        .returning(),
      'organization',
    )
    await testDb.db.insert(schema.member).values({
      organizationId: org.id,
      userId: owner.userId,
      role: 'owner',
    })
    const invite = (email: string) =>
      auth.api.createInvitation({
        headers: owner.headers,
        body: { email, role: 'member', organizationId: org.id },
      })
    return { org, owner, suffix, invite }
  }

  it(`allows ${MAX_TEAMMATES} pending invites, then refuses the next`, async () => {
    const { suffix, invite } = await workspaceWithOwner()
    for (let i = 0; i < MAX_TEAMMATES; i++) {
      await expect(
        invite(`teammate-${i}-${suffix}@example.com`),
      ).resolves.toMatchObject({ status: 'pending' })
    }
    await expect(
      invite(`one-too-many-${suffix}@example.com`),
    ).rejects.toMatchObject({ body: { code: 'INVITATION_LIMIT_REACHED' } })
  })

  it('counts members as well as pending invites, and frees canceled seats', async () => {
    const { org, owner, suffix, invite } = await workspaceWithOwner()
    // Two teammates already joined: two seats left.
    for (let i = 0; i < 2; i++) {
      const joined = await signUp(auth, `joined-${i}-${suffix}@example.com`)
      await testDb.db.insert(schema.member).values({
        organizationId: org.id,
        userId: joined.userId,
        role: 'member',
      })
    }
    const first = await invite(`a-${suffix}@example.com`)
    await invite(`b-${suffix}@example.com`)
    await expect(invite(`c-${suffix}@example.com`)).rejects.toMatchObject({
      body: { code: 'INVITATION_LIMIT_REACHED' },
    })

    await auth.api.cancelInvitation({
      headers: owner.headers,
      body: { invitationId: first.id },
    })
    await expect(invite(`c-${suffix}@example.com`)).resolves.toMatchObject({
      status: 'pending',
    })
  })

  it('refuses to accept an invite into a full workspace', async () => {
    const { org, owner, suffix } = await workspaceWithOwner()
    const invitee = await signUp(auth, `late-${suffix}@example.com`)
    const invitation = requireReturnedRow(
      await testDb.db
        .insert(schema.invitation)
        .values({
          organizationId: org.id,
          inviterId: owner.userId,
          email: `late-${suffix}@example.com`,
          role: 'member',
          status: 'pending',
          expiresAt: new Date(Date.now() + 48 * 3600 * 1000),
        })
        .returning(),
      'invitation',
    )
    // Fill every teammate seat directly, as if they joined meanwhile.
    for (let i = 0; i < MAX_TEAMMATES; i++) {
      const joined = await signUp(auth, `full-${i}-${suffix}@example.com`)
      await testDb.db.insert(schema.member).values({
        organizationId: org.id,
        userId: joined.userId,
        role: 'member',
      })
    }

    await expect(
      auth.api.acceptInvitation({
        headers: invitee.headers,
        body: { invitationId: invitation.id },
      }),
    ).rejects.toMatchObject({
      body: { code: 'ORGANIZATION_MEMBERSHIP_LIMIT_REACHED' },
    })
    const members = await testDb.db
      .select()
      .from(schema.member)
      .where(eq(schema.member.userId, invitee.userId))
    expect(members).toHaveLength(0)
  })
})
