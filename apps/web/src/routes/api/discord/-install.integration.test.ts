import { eq } from 'drizzle-orm'
import { Effect } from 'effect'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import {
  DISCORD_DEFAULT_BOT_PERMISSIONS,
  DISCORD_DEFAULT_INSTALL_SCOPES,
  resolveDiscordSetupState,
} from '@garden/connectors/discord/install'
import { createAppRequestContext } from '@/lib/server/context'
import { bindAppEnv, type AppEnv } from '@/lib/server/env'
import { Route as DiscordInstall } from './install'
import { Route as DiscordSetup } from './setup'
import {
  authTestOrigin as origin,
  seedWorkspaceActor,
  workspaceTestEnv,
  TEST_DB_HOOK_TIMEOUT_MS,
  type WorkspaceRole,
} from '../-callback-auth-fixture'
import { invokeRouteHandler } from '@/test/route-handler'

/** Sign-up sends a confirmation mail; this test has no Resend key. */
vi.mock('@/lib/server/email/verification', () => ({
  sendAccountVerificationEmail: vi.fn(async () => undefined),
}))

const gardenDevOrigin = 'https://garden-dev.flow-research.workers.dev'
const discordClientId = 'garden-discord-client'
const discordClientSecret = 'garden-discord-client-secret'
const discordBotToken = 'garden-discord-bot-token'

describe('Discord install start (Postgres + Better Auth)', () => {
  let testDb: TestDb
  let env: AppEnv
  const http = vi.fn<typeof fetch>()

  beforeAll(async () => {
    testDb = await startTestDb()
    env = workspaceTestEnv(testDb.databaseUrl)
    Object.assign(env, {
      DISCORD_CLIENT_ID: discordClientId,
      DISCORD_CLIENT_SECRET: discordClientSecret,
      DISCORD_BOT_TOKEN: discordBotToken,
    })
  }, TEST_DB_HOOK_TIMEOUT_MS)

  beforeEach(() => {
    env.ENVIRONMENT = 'test'
    env.BETTER_AUTH_URL = origin
    bindAppEnv(env)
    http.mockReset().mockImplementation(async () => {
      throw new Error('Unexpected provider HTTP request')
    })
    vi.stubGlobal('fetch', http)
  })

  afterEach(() => vi.unstubAllGlobals())
  afterAll(async () => testDb?.cleanup(), TEST_DB_HOOK_TIMEOUT_MS)

  const seedActor = (role: WorkspaceRole | null = 'member') =>
    seedWorkspaceActor(testDb.db, env, role)
  type Actor = Awaited<ReturnType<typeof seedActor>>

  async function invokeInstall(actor: Actor) {
    const request = new Request(new URL('/api/discord/install', origin), {
      headers: { cookie: actor.cookie, 'X-Workspace-ID': actor.workspaceId },
    })
    const context = createAppRequestContext(env, request)
    return invokeRouteHandler(DiscordInstall, 'GET', {
      request,
      context,
    }).finally(() => context.close())
  }

  async function invokeSetup(state: string) {
    const url = new URL('/api/discord/setup', gardenDevOrigin)
    url.search = new URLSearchParams({
      state,
      code: 'fixture-code',
      guild_id: '456',
      permissions: '8192',
    }).toString()
    const request = new Request(url)
    const context = createAppRequestContext(env, request)
    return invokeRouteHandler(DiscordSetup, 'GET', {
      request,
      context,
    }).finally(() => context.close())
  }

  it('rejects signed-out callers, workspace members, and outsiders before building a Discord redirect', async () => {
    const member = await seedActor('member')
    const outsider = await seedActor('admin')

    const anonymousRequest = new Request(
      new URL('/api/discord/install', origin),
      { headers: { 'X-Workspace-ID': member.workspaceId } },
    )
    const anonymousContext = createAppRequestContext(env, anonymousRequest)
    const anonymousResponse = await invokeRouteHandler(DiscordInstall, 'GET', {
      request: anonymousRequest,
      context: anonymousContext,
    }).finally(() => anonymousContext.close())
    expect(anonymousResponse.status).toBe(401)
    expect(anonymousResponse.headers.get('location')).toBeNull()

    const memberResponse = await invokeInstall(member)
    expect(memberResponse.status).toBe(403)
    expect(memberResponse.headers.get('location')).toBeNull()

    const outsiderResponse = await invokeInstall({
      ...outsider,
      workspaceId: member.workspaceId,
    })
    expect(outsiderResponse.status).toBe(403)
    expect(outsiderResponse.headers.get('location')).toBeNull()
    expect(http).not.toHaveBeenCalled()
  })

  it.each(['admin', 'owner'] as const)(
    'redirects a workspace %s to Discord authorization and completes the garden-dev installation',
    async (role) => {
      const actor = await seedActor(role)
      env.ENVIRONMENT = 'development'
      env.BETTER_AUTH_URL = gardenDevOrigin
      bindAppEnv(env)

      const startResponse = await invokeInstall(actor)
      expect(startResponse.status).toBe(302)
      const location = startResponse.headers.get('location') ?? ''
      const authorizationUrl = new URL(location)
      expect(authorizationUrl.origin).toBe('https://discord.com')
      expect(authorizationUrl.pathname).toBe('/oauth2/authorize')
      expect(authorizationUrl.searchParams.get('response_type')).toBe('code')
      expect(authorizationUrl.searchParams.get('client_id')).toBe(
        discordClientId,
      )
      expect(authorizationUrl.searchParams.get('scope')).toBe(
        DISCORD_DEFAULT_INSTALL_SCOPES.join(' '),
      )
      expect(authorizationUrl.searchParams.get('permissions')).toBe(
        DISCORD_DEFAULT_BOT_PERMISSIONS,
      )
      expect(authorizationUrl.searchParams.get('redirect_uri')).toBe(
        `${gardenDevOrigin}/api/discord/setup`,
      )
      expect(authorizationUrl.searchParams.get('integration_type')).toBe('0')
      expect(authorizationUrl.searchParams.get('prompt')).toBe('consent')
      expect(location).not.toContain(discordClientSecret)
      expect(location).not.toContain(discordBotToken)

      const state = authorizationUrl.searchParams.get('state') ?? ''
      const resolvedState = await Effect.runPromise(
        resolveDiscordSetupState({ secret: env.BETTER_AUTH_SECRET, state }),
      )
      expect(resolvedState).toMatchObject({
        userId: actor.userId,
        workspaceId: actor.workspaceId,
      })

      const tokenRequests: Request[] = []
      http.mockImplementation(async (input, init) => {
        const request =
          input instanceof Request ? input : new Request(input, init)
        const url = new URL(request.url)
        if (url.href === 'https://discord.com/api/v10/oauth2/token') {
          tokenRequests.push(request)
          return Response.json({
            access_token: 'fixture-access',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: DISCORD_DEFAULT_INSTALL_SCOPES.join(' '),
            guild: { id: '456', name: 'Fixture guild' },
          })
        }
        if (url.href === 'https://discord.com/api/v10/guilds/456') {
          expect(request.headers.get('authorization')).toBe(
            `Bot ${discordBotToken}`,
          )
          return Response.json({ id: '456', name: 'Fixture guild' })
        }
        throw new Error(`Unexpected provider URL: ${url.origin}${url.pathname}`)
      })

      const callbackResponse = await invokeSetup(state)
      expect(callbackResponse.status).toBe(302)
      const callbackLocation = new URL(
        callbackResponse.headers.get('location') ?? '',
      )
      expect(callbackLocation.origin).toBe(gardenDevOrigin)
      expect(callbackLocation.pathname).toBe('/home')
      expect(callbackLocation.searchParams.get('connection')).toBe('discord')
      expect(callbackLocation.searchParams.get('status')).toBe('connected')

      expect(tokenRequests).toHaveLength(1)
      const tokenRequest = tokenRequests[0]
      expect(tokenRequest?.method).toBe('POST')
      expect(tokenRequest?.headers.get('authorization')).toBe(
        `Basic ${btoa(`${discordClientId}:${discordClientSecret}`)}`,
      )
      const tokenBody = new URLSearchParams(await tokenRequest?.text())
      expect(tokenBody.get('grant_type')).toBe('authorization_code')
      expect(tokenBody.get('code')).toBe('fixture-code')
      expect(tokenBody.get('redirect_uri')).toBe(
        `${gardenDevOrigin}/api/discord/setup`,
      )

      const [installation] = await testDb.db
        .select()
        .from(schema.discordBotInstallation)
        .where(eq(schema.discordBotInstallation.workspaceId, actor.workspaceId))
      expect(installation).toEqual(
        expect.objectContaining({
          workspaceId: actor.workspaceId,
          guildId: '456',
          guildName: 'Fixture guild',
          permissions: '8192',
          scopes: [...DISCORD_DEFAULT_INSTALL_SCOPES],
          status: 'connected',
          connectedBy: actor.userId,
        }),
      )
      expect(http).toHaveBeenCalledTimes(2)
    },
  )
})
