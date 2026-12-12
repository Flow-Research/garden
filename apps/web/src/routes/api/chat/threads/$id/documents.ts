import { Buffer } from 'node:buffer'
import { Result, TaggedError } from 'better-result'
import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { uploadChatThreadDocument } from '@/lib/server/chat-agents'
import { badRequest } from '@/lib/server/control-plane'
import { listThreadDocumentAttachments } from '@/lib/server/documents/list-thread-service'
import {
  multipartErrorResponse,
  readMultipartForm,
} from '@/lib/server/multipart'
import { MAX_FILE_SIZE } from '@garden/core/constants/upload'
import { getThreadAccess } from '@/lib/server/chat-threads'

class DocumentUploadError extends TaggedError('DocumentUploadError')<{
  message: string
}>() {}

/** List or upload chat-thread document attachments. */
export const Route = createFileRoute('/api/chat/threads/$id/documents')({
  server: {
    handlers: {
      GET: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const routeParams = params as { id: string }
        const access = await getThreadAccess(appContext, routeParams.id)
        if (access instanceof Response) return access

        const attachmentsResult = await listThreadDocumentAttachments(
          access.db,
          {
            threadId: access.thread.id,
            workspaceId: access.thread.workspaceId,
          },
        )
        return attachmentsResult.match({
          ok: (attachments) =>
            Response.json({
              ok: true,
              attachments,
            }),
          err: (error) =>
            Response.json({ error: error.message }, { status: error.status }),
        })
      },
      POST: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const routeParams = params as { id: string }
        const access = await getThreadAccess(appContext, routeParams.id)
        if (access instanceof Response) return access

        const formResult = await readMultipartForm(request, MAX_FILE_SIZE)
        if (formResult.isErr()) return multipartErrorResponse(formResult.error)

        const file = formResult.value.get('file')
        if (!(file instanceof File)) return badRequest('Missing document file')
        if (file.size > MAX_FILE_SIZE) {
          return Response.json(
            { error: 'File exceeds 100 MB limit' },
            { status: 413 },
          )
        }

        const bytesResult = await Result.tryPromise({
          try: async () => Buffer.from(await file.arrayBuffer()),
          catch: (error) =>
            new DocumentUploadError({
              message: error instanceof Error ? error.message : String(error),
            }),
        })
        if (bytesResult.isErr()) return badRequest(bytesResult.error.message)

        const result = await uploadChatThreadDocument({
          threadId: access.thread.id,
          hostName: access.hostName,
          filename: file.name,
          mediaType: file.type || null,
          base64: bytesResult.value.toString('base64'),
        })

        return Response.json(result, { status: result?.ok ? 201 : 400 })
      },
    },
  },
})
