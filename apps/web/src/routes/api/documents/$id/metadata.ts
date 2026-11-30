import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { getChatDocumentAccess } from '@/lib/server/documents/access'
import { getDocumentMetadata } from '@/lib/server/documents/metadata-service'

/**
 * `/api/documents/$id/metadata`. Auth via document access; metadata DTO from
 * documents service / queries.
 */
export const Route = createFileRoute('/api/documents/$id/metadata')({
  server: {
    handlers: {
      GET: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const routeParams = params as { id: string }
        const access = await getChatDocumentAccess(appContext, routeParams.id)
        if (access instanceof Response) return access

        const result = await getDocumentMetadata(access.db, routeParams.id)
        if (result.isErr()) {
          return Response.json(
            { ok: false, error: result.error.message },
            { status: result.error.status },
          )
        }

        return Response.json({
          ok: true,
          metadata: result.value,
        })
      },
    },
  },
})
