import { readFile } from 'node:fs/promises'
import { Result } from 'better-result'
import { parse } from 'yaml'
import { DUPLICATE_START_CLEANUP_MS } from '../runner/duplicate-start.ts'
import { z } from 'zod'
import { evalConfigurationSchema, evalTargetUrlSchema } from '../index.ts'

export const millisecondsSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(evalConfigurationSchema.shape.deadlineMs)

export const RESET_TERM_GRACE_MS = 10_000
export const RESET_EXIT_WAIT_MS = 5_000
export const STEP_MARGIN_MS = 310_000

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
        Math.max(v.GARDEN_EVAL_POLL_INTERVAL_MS, DUPLICATE_START_CLEANUP_MS) <=
        STEP_MARGIN_MS,
    'Reset, cleanup and authentication must fit in the eval step margin.',
  )

export const nightlyEnvironmentSchema = z.object({
  GARDEN_EVAL_BASE_URL: evalTargetUrlSchema,
  GARDEN_EVAL_EMAIL: z.email(),
  GARDEN_EVAL_PASSWORD: z.string().min(1),
  GARDEN_DEPLOY_TARGET: z.literal('eval'),
})

/**
 * The longest the Evals job spent outside the eval step: 185 s before it in
 * run 50004329408 and 2 s after it, the most across runs 49740862095,
 * 50004329408, 50131011781, 50131944458, 50247935229, 50457947344,
 * 50595240901, 50645096504, 50646042168, 50740238954, 50755824148 and
 * 51006621283 (16 to 22 Dec 2026).
 */
export const MEASURED_SETUP_MS = 187_000

const workflowSchema = z.object({
  jobs: z.object({
    eval: z.object({ 'timeout-minutes': z.number().int().positive() }),
  }),
})

const promptfooConfigSchema = z.object({
  tests: z.array(
    z.object({
      options: z
        .object({ repeat: z.number().int().positive().optional() })
        .optional(),
    }),
  ),
  evaluateOptions: z.object({ repeat: z.number().int().positive() }),
})

/** What the budget check needs from the workflow and the Promptfoo config. */
export type NightlyPlan = { trials: number; jobTimeoutMinutes: number }

/** Reads the trial count, repeats included, and the Evals job's time limit. */
export async function readNightlyPlan(input: {
  workflowPath: string
  promptfooConfigPath: string
}): Promise<Result<NightlyPlan, string>> {
  const read = (path: string) =>
    Result.tryPromise({
      try: async (): Promise<unknown> => parse(await readFile(path, 'utf8')),
      catch: () => `Could not read ${path}.`,
    })
  return Result.gen(async function* () {
    const workflow = workflowSchema.safeParse(
      yield* Result.await(read(input.workflowPath)),
    )
    const config = promptfooConfigSchema.safeParse(
      yield* Result.await(read(input.promptfooConfigPath)),
    )
    if (!workflow.success || !config.success)
      return Result.err(
        'The Evals workflow or Promptfoo config has an unexpected shape.',
      )
    const trials = config.data.tests.reduce(
      (sum, test) =>
        sum + (test.options?.repeat ?? config.data.evaluateOptions.repeat),
      0,
    )
    return Result.ok({
      trials,
      jobTimeoutMinutes: workflow.data.jobs.eval['timeout-minutes'],
    })
  })
}

/**
 * Refuses a plan whose worst case could outlast the job. Each Promptfoo step
 * cap already covers that trial's reset, which the step margin refinement
 * above checks. GitHub stops a job at timeout-minutes, and Promptfoo writes
 * its report only when it ends, so the worst case must fit with room for the
 * measured setup.
 */
export function checkNightlyBudget(
  plan: NightlyPlan,
  budget: z.infer<typeof nightlyBudgetSchema>,
): Result<void, string> {
  const stepCapMs = budget.GARDEN_EVAL_DEADLINE_MS + STEP_MARGIN_MS
  const worstCaseMs =
    plan.trials * stepCapMs +
    budget.EVAL_SIGN_IN_DEADLINE_MS +
    budget.EVAL_SIGN_OUT_DEADLINE_MS
  const availableMs = plan.jobTimeoutMinutes * 60_000 - MEASURED_SETUP_MS
  if (worstCaseMs <= availableMs) return Result.ok()
  return Result.err(
    `The worst case of ${plan.trials} trials at ${stepCapMs / 1000} s each, ` +
      `plus sign-in and sign-out, is ${Math.ceil(worstCaseMs / 1000)} s. ` +
      `The job allows ${availableMs / 1000} s after setup ` +
      `(timeout-minutes ${plan.jobTimeoutMinutes}). Lower a deadline, run ` +
      'fewer trials, or raise timeout-minutes.',
  )
}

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
