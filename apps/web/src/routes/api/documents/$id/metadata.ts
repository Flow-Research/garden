import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { getChatDocumentAccess } from '@/lib/server/documents/access'
import { getDocumentMetadata } from '@/lib/server/documents/metadata-service'

/** GET document metadata after chat-document access. */
export const Route = createFileRoute('/api/documents/$id/metadata')({
  server: {
    handlers: {
      GET: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const routeParams = params as { id: string }
        const access = await getChatDocumentAccess(appContext, routeParams.id)
        if (access instanceof Response) return access

        const result = await getDocumentMetadata(access.db, routeParams.id)
        return result.match({
          ok: (metadata) => Response.json({ ok: true, metadata }),
          err: (error) =>
            Response.json(
              { ok: false, error: error.message },
              { status: error.status },
            ),
        })
      },
    },
  },
})

