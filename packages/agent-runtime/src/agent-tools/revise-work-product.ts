import { Result } from 'better-result'
import { tool } from 'ai'
import { and, eq, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import * as schema from '@garden/db/schema'
import { upsertWorkProductReviewInbox } from '@garden/db/inbox'
import { GARDEN_ANALYTICS_EVENTS } from '@garden/observability/analytics/events'
import {
  appendIssueRunEvent,
  dbError,
  getIssueRunDb,
  IssueRunToolError,
  previousVersionsCount,
  requireRunState,
  toolErrorResult,
  toolOkResult,
  updateRunStatus,
  type IssueRunToolContext,
} from './issue-run-tool-context'

export const reviseWorkProductInputSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().trim().min(1).max(240).optional(),
    body: z.string().trim().min(1).max(200_000),
    change_summary: z.string().trim().min(1).max(1000).optional(),
  })
  .strict()

export function createReviseWorkProductTool(context: IssueRunToolContext) {
  return tool({
    description:
      'Revise an existing issue work product in place. The old body is stored in payload.previous_versions.',
    inputSchema: reviseWorkProductInputSchema,
    execute: async (input) => {
      const runResult = requireRunState(context)
      if (runResult.isErr()) return toolErrorResult(runResult.error)
      const run = runResult.value
      const db = getIssueRunDb(context.env.HYPERDRIVE.connectionString)
      const now = new Date()

      const writeResult = await Result.tryPromise({
        try: async () => {
          const [existing] = await db
            .select()
            .from(schema.issueWorkProduct)
            .where(
              and(
                eq(schema.issueWorkProduct.id, input.id),
                eq(schema.issueWorkProduct.workspaceId, run.workspaceId),
                eq(schema.issueWorkProduct.issueId, run.issueId),
              ),
            )
            .limit(1)
          if (!existing) return null
          if (existing.status === 'applying') return 'applying' as const

          /**
           * The replaced version is serialized here and bound as one ::jsonb
           * param. Binding each field inside jsonb_build_object (variadic
           * "any") left Postgres unable to infer their types, so every revise
           * failed with "could not determine data type of parameter $7"
           * (FLO-150, run b749d28b).
           */
          const previousVersion = {
            body: existing.body ?? '',
            title: existing.title ?? '',
            replaced_at: now.toISOString(),
            agent_id: run.agentId,
            change_summary: input.change_summary ?? null,
          }
          const [updated] = await db
            .update(schema.issueWorkProduct)
            .set({
              title: input.title ?? existing.title,
              body: input.body,
              runId: run.runId,
              agentId: run.agentId,
              status: 'review',
              reviewState: 'pending',
              payload: sql`
                jsonb_set(
                  coalesce(${schema.issueWorkProduct.payload}, '{}'::jsonb),
                  '{previous_versions}',
                  coalesce(${schema.issueWorkProduct.payload}->'previous_versions', '[]'::jsonb) ||
                    jsonb_build_array(${JSON.stringify(previousVersion)}::jsonb),
                  true
                )
              ` as never,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.issueWorkProduct.id, input.id),
                ne(schema.issueWorkProduct.status, 'applying'),
              ),
            )
            .returning()
          if (updated) {
            await db
              .update(schema.issue)
              .set({
                status: 'in_review',
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.issue.id, run.issueId),
                  sql`${schema.issue.status} not in ('done', 'cancelled')`,
                ),
              )
            await upsertWorkProductReviewInbox({
              db,
              workspaceId: run.workspaceId,
              workProductId: updated.id,
            })
            return updated
          }
          // The update matches nothing when the row was deleted or claimed
          // between the two statements. Tell them apart so a deleted work
          // product is not reported as applying.
          const [current] = await db
            .select({ id: schema.issueWorkProduct.id })
            .from(schema.issueWorkProduct)
            .where(
              and(
                eq(schema.issueWorkProduct.id, input.id),
                eq(schema.issueWorkProduct.workspaceId, run.workspaceId),
                eq(schema.issueWorkProduct.issueId, run.issueId),
              ),
            )
            .limit(1)
          return current ? ('applying' as const) : null
        },
        catch: (cause) => dbError('revise issue work product', cause),
      })
      if (writeResult.isErr()) return toolErrorResult(writeResult.error)
      const revised = writeResult.value
      if (revised === 'applying') {
        return toolErrorResult(
          new IssueRunToolError({
            code: 'invalid_state',
            message:
              'Work product is being applied. Retry after the apply finishes.',
          }),
        )
      }
      if (!revised) {
        return toolErrorResult(
          new IssueRunToolError({
            code: 'not_found',
            message: 'Work product not found.',
          }),
        )
      }

      const eventResult = await appendIssueRunEvent({
        db,
        run,
        eventType: 'issue_run:work_product_created',
        stream: 'agent',
        message: 'Revised a work product',
        payload: {
          revised: true,
          work_product_id: input.id,
          title: revised.title ?? input.title ?? 'Work product',
          previous_versions_count: previousVersionsCount(revised.payload),
          change_summary: input.change_summary ?? null,
        },
      })
      if (eventResult.isErr()) return toolErrorResult(eventResult.error)

      const statusResult = await updateRunStatus({
        db,
        run,
        status: 'succeeded',
        finished: true,
        resultJson: {
          resolution: 'revise_work_product',
          work_product_id: input.id,
        },
      })
      if (statusResult.isErr()) return toolErrorResult(statusResult.error)
      if (!statusResult.value) {
        return toolErrorResult(
          new IssueRunToolError({
            code: 'invalid_state',
            message: 'Issue run is no longer active.',
          }),
        )
      }

      const succeededEventResult = await appendIssueRunEvent({
        db,
        run,
        eventType: 'issue_run:succeeded',
        stream: 'system',
        message: 'Run succeeded',
        payload: { resolution: 'revise_work_product' },
      })
      if (succeededEventResult.isErr())
        return toolErrorResult(succeededEventResult.error)

      context.captureAnalytics(GARDEN_ANALYTICS_EVENTS.workProductSubmitted, {
        work_product_id: input.id,
        title: input.title ?? revised.title,
        body: input.body,
        change_summary: input.change_summary,
        previous_versions_count: previousVersionsCount(revised.payload),
        revised: true,
        review_state: 'pending',
      })
      context.recordResolution('revise_work_product')
      return toolOkResult({
        work_product_id: input.id,
        previous_versions_count: previousVersionsCount(revised.payload),
        run_status: 'succeeded',
      })
    },
  })
}
