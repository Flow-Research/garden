import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { automationErr } from '@/lib/server/automations'
import { getAutomationDetail } from '@/lib/server/automations/get-service'
import { automationServiceResponse } from '@/lib/server/automations/http'
import { loadAutomation } from '@/lib/server/automations/load-service'
import {
  archiveAutomation,
  updateAutomation,
} from '@/lib/server/automations/update-service'
import { notFound, requireWorkspaceAccess } from '@/lib/server/control-plane'
import { appEnv } from '@/lib/server/env'
import {
  requireWorkspaceMember,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'
import {
  parseJsonBody,
  updateAutomationBodySchema,
} from '@/lib/server/validation/automations'

/**
 * `/api/automations/$id` get/update/archive. Auth + Zod here; writes and
 * schedule sync in automations services / queries.
 */
export const Route = createFileRoute('/api/automations/$id')({
  server: {
    handlers: {
      GET: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const loaded = await loadAutomation(await appContext.db(), params.id)
        if (loaded.isErr()) return automationServiceResponse(loaded)
        if (!loaded.value) return notFound('Automation not found')

        const access = await requireWorkspaceAccess(
          request,
          loaded.value.workspaceId,
        )
        if (access instanceof Response) return access

        const detail = await getAutomationDetail(
          await appContext.db(),
          loaded.value,
        )
        return automationServiceResponse(detail)
      },
      PATCH: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const db = await appContext.db()
        const loaded = await loadAutomation(db, params.id)
        if (loaded.isErr()) return automationServiceResponse(loaded)
        if (!loaded.value) return notFound('Automation not found')

        const access = await requireWorkspaceMember(
          appContext,
          loaded.value.workspaceId,
          workspacePermissions.automationManage,
        )
        if (access instanceof Response) return access

        const bodyResult = await parseJsonBody(
          request,
          updateAutomationBodySchema,
          'Invalid automation payload',
        )
        if (bodyResult.isErr()) return automationErr(bodyResult.error.message)

        const result = await updateAutomation({
          db,
          env: appEnv,
          automation: loaded.value,
          actorId: access.session.user.id,
          body: bodyResult.value,
        })
        return automationServiceResponse(result)
      },
      DELETE: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const db = await appContext.db()
        const loaded = await loadAutomation(db, params.id)
        if (loaded.isErr()) return automationServiceResponse(loaded)
        if (!loaded.value) return notFound('Automation not found')

        const access = await requireWorkspaceMember(
          appContext,
          loaded.value.workspaceId,
          workspacePermissions.automationManage,
        )
        if (access instanceof Response) return access

        const result = await archiveAutomation({
          db,
          env: appEnv,
          automation: loaded.value,
        })
        return automationServiceResponse(result)
      },
    },
  },
})
