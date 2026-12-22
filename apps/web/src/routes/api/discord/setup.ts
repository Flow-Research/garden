import { Effect, Layer, Option, Result, Schema } from 'effect'
import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { badRequest } from '@/lib/server/control-plane'
import { syncCapabilities } from '@/lib/server/capability-sync'
import { appEnv } from '@/lib/server/env'
import {
  requireVerifiedWorkspaceActorPermission,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'
import { captureApiFailure } from '@/lib/server/api-logging'
import {
  completeDiscordBotInstallation,
  discordInstallConfig,
  discordRedirectOrigin,
  setDiscordInstallStatus,
} from '@/lib/server/discord-install'
import { resolveDiscordSetupState } from '@garden/connectors/discord/install'
import {
  makeDiscordBaseLayer,
  makeDiscordHttpClientLayer,
} from '@garden/connectors/discord/services'

const DiscordCallbackQuery = Schema.Struct({
  code: Schema.OptionFromNullishOr(Schema.String),
  state: Schema.OptionFromNullishOr(Schema.String),
  guildId: Schema.OptionFromNullishOr(Schema.String),
  permissions: Schema.OptionFromNullishOr(Schema.String),
  error: Schema.OptionFromNullishOr(Schema.String),
})

const decodeCallbackQuery = Effect.fn('DiscordSetup.decodeQuery')(function* (
  request: Request,
) {
  const params = URL.parse(request.url)?.searchParams
  return yield* Schema.decodeUnknownEffect(DiscordCallbackQuery)({
    code: params?.get('code') ?? null,
    state: params?.get('state') ?? null,
    guildId: params?.get('guild_id') ?? null,
    permissions: params?.get('permissions') ?? null,
    error: params?.get('error') ?? null,
  })
})

/**
 * Returns to `/home` in the workspace the signed state names. The return is a
 * full-page navigation; without `workspace_id` the app would boot into the
 * session's active workspace, which another tab may have switched.
 */
const workspaceRedirect = (
  request: Request,
  workspaceId: string,
  status: 'connected' | 'degraded' | 'error',
): Response => {
  const url = new URL('/home', discordRedirectOrigin({ env: appEnv, request }))
  url.searchParams.set('connection', 'discord')
  url.searchParams.set('status', status)
  url.searchParams.set('workspace_id', workspaceId)
  return new Response(null, {
    status: 302,
    headers: { location: url.toString() },
  })
}

/** Completes Discord bot authorization using signed state rather than browser session cookies. */
export const Route = createFileRoute('/api/discord/setup')({
  server: {
    handlers: {
      GET: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const queryResult = await Effect.runPromise(
          Effect.result(decodeCallbackQuery(request)),
        )
        if (Result.isFailure(queryResult)) {
          return badRequest('Discord callback query is invalid')
        }
        const query = queryResult.success
        if (Option.isNone(query.state)) {
          return badRequest('Discord callback is missing state')
        }

        const stateResult = await Effect.runPromise(
          Effect.result(
            resolveDiscordSetupState({
              secret: appEnv.BETTER_AUTH_SECRET,
              state: query.state.value,
            }),
          ),
        )
        if (Result.isFailure(stateResult)) {
          return badRequest(stateResult.failure.message)
        }
        const state = stateResult.success
        const denied = await requireVerifiedWorkspaceActorPermission({
          appContext,
          userId: state.userId,
          workspaceId: state.workspaceId,
          permissions: workspacePermissions.connectionManage,
        })
        if (denied) return denied
        if (Option.isSome(query.error)) {
          return workspaceRedirect(request, state.workspaceId, 'error')
        }
        if (Option.isNone(query.code)) {
          return badRequest('Discord callback is missing code')
        }

        const configResult = await Effect.runPromise(
          Effect.result(discordInstallConfig({ env: appEnv, request })),
        )
        if (Result.isFailure(configResult)) {
          await captureApiFailure({
            request,
            event: 'discord.install.config_failed',
            error: configResult.failure,
          })
          return Response.json(
            { error: configResult.failure.message },
            { status: 500 },
          )
        }
        const config = configResult.success
        const layer = Layer.mergeAll(
          makeDiscordHttpClientLayer(),
          makeDiscordBaseLayer({ botToken: config.botToken }),
        )
        const db = await appContext.db()
        const installResult = await Effect.runPromise(
          Effect.result(
            Effect.provide(
              completeDiscordBotInstallation({
                db,
                config,
                userId: state.userId,
                workspaceId: state.workspaceId,
                code: query.code.value,
                guildId: Option.getOrUndefined(query.guildId),
                permissions: Option.getOrUndefined(query.permissions),
              }),
              layer,
            ),
          ),
        )
        if (Result.isFailure(installResult)) {
          await captureApiFailure({
            request,
            event: 'discord.install.callback_failed',
            error: installResult.failure,
          })
          return workspaceRedirect(request, state.workspaceId, 'error')
        }

        const syncResult = await Effect.runPromise(
          Effect.result(
            syncCapabilities('discord', state.userId, state.workspaceId),
          ),
        )
        if (Result.isFailure(syncResult)) {
          await captureApiFailure({
            request,
            event: 'discord.install.capability_sync_failed',
            error: syncResult.failure,
            level: 'warn',
          })
          await Effect.runPromise(
            setDiscordInstallStatus(db, state.workspaceId, 'degraded'),
          )
          return workspaceRedirect(request, state.workspaceId, 'degraded')
        }
        return workspaceRedirect(request, state.workspaceId, 'connected')
      },
    },
  },
})
