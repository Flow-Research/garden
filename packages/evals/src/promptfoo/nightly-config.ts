import { z } from 'zod'
import { evalConfigurationSchema, evalTargetUrlSchema } from '../index.ts'
import { ISSUE_RUN_CLEANUP_MS } from '../runner/issue-run.ts'

export const millisecondsSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(evalConfigurationSchema.shape.deadlineMs)

export const RESET_TERM_GRACE_MS = 10_000
export const RESET_EXIT_WAIT_MS = 5_000
export const STEP_MARGIN_MS = 300_000

export const nightlyBudgetSchema = z
  .object({
    GARDEN_EVAL_DEADLINE_MS: millisecondsSchema,
    GARDEN_EVAL_POLL_INTERVAL_MS: millisecondsSchema,
    EVAL_RESET_DEADLINE_MS: millisecondsSchema,
    EVAL_SIGN_IN_DEADLINE_MS: millisecondsSchema,
    EVAL_SIGN_OUT_DEADLINE_MS: millisecondsSchema,
  })
  .refine(
    (v) =>
      v.GARDEN_EVAL_DEADLINE_MS + STEP_MARGIN_MS <= 2_147_483_647 &&
      v.GARDEN_EVAL_POLL_INTERVAL_MS <=
        Math.min(10_000, v.GARDEN_EVAL_DEADLINE_MS) &&
      v.EVAL_RESET_DEADLINE_MS +
        RESET_TERM_GRACE_MS +
        RESET_EXIT_WAIT_MS +
        v.EVAL_SIGN_IN_DEADLINE_MS +
        v.EVAL_SIGN_OUT_DEADLINE_MS +
        ISSUE_RUN_CLEANUP_MS <=
        STEP_MARGIN_MS,
    'Reset, cleanup and authentication must fit in the eval step margin.',
  )

export const nightlyEnvironmentSchema = z.object({
  GARDEN_EVAL_BASE_URL: evalTargetUrlSchema,
  GARDEN_EVAL_EMAIL: z.email(),
  GARDEN_EVAL_PASSWORD: z.string().min(1),
  GARDEN_DEPLOY_TARGET: z.literal('eval'),
})

export const resetReceiptSchema = z
  .object({
    agentId: z.uuid(),
    workspaceId: z.uuid(),
    resetStartedAt: z.iso.datetime(),
    resetMs: z.number().int().nonnegative(),
  })
  .strict()

export const nightlyTestVarsSchema = z.object({
  taskId: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,99}$/),
})
