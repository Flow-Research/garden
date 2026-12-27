import { eq } from 'drizzle-orm'
import { createFileRoute } from '@tanstack/react-router'
import {
  badRequest,
  requireSession,
  unauthorized,
} from '@/lib/server/control-plane'
import { parseJsonBody, updateMeBodySchema } from '@/lib/server/validation/me'
import { requireAppRequestContext } from '@/lib/server/context'
import { schema } from '@/lib/server/db'
import { toCoreUser } from '@/lib/server/session'

export const Route = createFileRoute('/api/me')({
  server: {
    handlers: {
      GET: async ({ context }) => {
        const appContext = requireAppRequestContext(context)
        const session = await requireSession(appContext)
        if (!session) return unauthorized()

        const db = await appContext.db()
        const [user] = await db
          .select()
          .from(schema.user)
          .where(eq(schema.user.id, session.user.id))

        if (!user) return unauthorized()

        return Response.json(
          toCoreUser({
            id: user.id,
            email: user.email,
            name: user.name,
            image: user.avatarUrl ?? null,
            productTourCompletedAt: user.productTourCompletedAt,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
          }),
        )
      },
      PATCH: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const session = await requireSession(appContext)
        if (!session) return unauthorized()

        const bodyResult = await parseJsonBody(
          request,
          updateMeBodySchema,
          'Invalid profile payload',
        )
        if (bodyResult.isErr()) return badRequest(bodyResult.error.message)
        const body = bodyResult.value

        const updateValues: Partial<typeof schema.user.$inferInsert> = {}

        if (typeof body.name === 'string') {
          updateValues.name = body.name
        }

        if (Object.prototype.hasOwnProperty.call(body, 'avatar_url')) {
          updateValues.avatarUrl = body.avatar_url ?? null
        }

        if (body.product_tour_completed) {
          updateValues.productTourCompletedAt = new Date()
        }

        if (Object.keys(updateValues).length === 0) {
          return badRequest('No valid changes submitted')
        }

        updateValues.updatedAt = new Date()

        const db = await appContext.db()
        const [updated] = await db
          .update(schema.user)
          .set(updateValues)
          .where(eq(schema.user.id, session.user.id))
          .returning()

        if (!updated) return unauthorized()

        return Response.json(
          toCoreUser({
            id: updated.id,
            email: updated.email,
            name: updated.name,
            image: updated.avatarUrl ?? null,
            productTourCompletedAt: updated.productTourCompletedAt,
            createdAt: updated.createdAt,
            updatedAt: updated.updatedAt,
          }),
        )
      },
    },
  },
})
