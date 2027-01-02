import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { badRequest, notFound } from '@/lib/server/control-plane'
import { getThreadAccess } from '@/lib/server/chat-threads'
import { getChatThreadAssistantReplyAttribution } from '@/lib/server/chat-agents'
import {
  listChatMessageRatings,
  saveChatMessageRating,
} from '@/lib/server/queries/chat-message-ratings'
import {
  chatMessageRatingBodySchema,
  parseJsonBody,
} from '@/lib/server/validation/chat'

export const Route = createFileRoute('/api/chat/threads/$id/ratings')({
  server: {
    handlers: {
      GET: async ({ context, params }) => {
        const access = await getThreadAccess(
          requireAppRequestContext(context),
          params.id,
        )
        if (access instanceof Response) return access
        if (access.thread.runtimeKind !== 'chat') {
          return notFound('Chat thread not found')
        }

        const ratings = await listChatMessageRatings(
          access.db,
          access.thread.id,
          access.session.user.id,
        )
        return Response.json({ ratings })
      },
      PUT: async ({ context, params, request }) => {
        const access = await getThreadAccess(
          requireAppRequestContext(context),
          params.id,
        )
        if (access instanceof Response) return access
        if (access.thread.runtimeKind !== 'chat') {
          return notFound('Chat thread not found')
        }

        const parsed = await parseJsonBody(
          request,
          chatMessageRatingBodySchema,
          'Invalid response rating',
        )
        if (parsed.isErr()) return badRequest(parsed.error.message)

        const { messageId, rating } = parsed.value
        const attribution =
          rating === null
            ? null
            : await getChatThreadAssistantReplyAttribution({
                threadId: access.thread.runtimeKey,
                hostName: access.hostName,
                messageId,
              })
        if (rating !== null && !attribution) {
          return notFound('Assistant reply not found')
        }

        const outcome = await saveChatMessageRating(access.db, {
          threadId: access.thread.id,
          userId: access.session.user.id,
          messageId,
          rating,
          modelId: attribution?.modelId ?? null,
          traceId: attribution?.traceId ?? null,
        })
        if (outcome === 'thread_not_found') {
          return notFound('Chat thread not found')
        }
        return Response.json({ messageId, rating })
      },
    },
  },
})
