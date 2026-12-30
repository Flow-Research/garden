import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  checkNightlyBudget,
  nightlyBudgetSchema,
  readNightlyPlan,
  STEP_MARGIN_MS,
} from './nightly-config.ts'

it('does not let the eval deadline plus its margin overflow Node’s timer', () => {
  const budget = {
    GARDEN_EVAL_DEADLINE_MS: String(2_147_483_647 - STEP_MARGIN_MS),
    GARDEN_EVAL_POLL_INTERVAL_MS: '1000',
    EVAL_RESET_DEADLINE_MS: '225000',
    EVAL_SIGN_IN_DEADLINE_MS: '15000',
    EVAL_SIGN_OUT_DEADLINE_MS: '15000',
  }
  assert.equal(nightlyBudgetSchema.safeParse(budget).success, true)
  assert.equal(
    nightlyBudgetSchema.safeParse({
      ...budget,
      GARDEN_EVAL_DEADLINE_MS: String(
        Number(budget.GARDEN_EVAL_DEADLINE_MS) + 1,
      ),
    }).success,
    false,
  )
})

const workflowBudget = nightlyBudgetSchema.parse({
  GARDEN_EVAL_DEADLINE_MS: '240000',
  GARDEN_EVAL_POLL_INTERVAL_MS: '1000',
  EVAL_RESET_DEADLINE_MS: '225000',
  EVAL_SIGN_IN_DEADLINE_MS: '15000',
  EVAL_SIGN_OUT_DEADLINE_MS: '15000',
})

it('refuses a plan whose worst case outlasts the job', () => {
  const fits = checkNightlyBudget(
    { trials: 4, jobTimeoutMinutes: 60 },
    workflowBudget,
  )
  assert.equal(fits.isOk(), true)
  const tooMany = checkNightlyBudget(
    { trials: 7, jobTimeoutMinutes: 60 },
    workflowBudget,
  )
  assert.ok(tooMany.isErr())
  assert.match(tooMany.error, /7 trials at 540 s each/)
})

it('fits the committed workflow and Promptfoo config', async () => {
  const plan = await readNightlyPlan({
    workflowPath: fileURLToPath(
      new URL('../../../../.github/workflows/evals.yml', import.meta.url),
    ),
    promptfooConfigPath: fileURLToPath(
      new URL('../../promptfooconfig.yaml', import.meta.url),
    ),
  })
  assert.ok(plan.isOk(), plan.isErr() ? plan.error : '')
  assert.equal(
    plan.value.trials,
    6,
    'three brief repeats and three other trials',
  )
  const step = (
    await readFile(
      new URL('../../../../.github/workflows/evals.yml', import.meta.url),
      'utf8',
    )
  ).match(/GARDEN_EVAL_DEADLINE_MS: '(\d+)'/)
  assert.equal(step?.[1], '240000', 'the test budget matches the workflow')
  const fits = checkNightlyBudget(plan.value, workflowBudget)
  assert.ok(fits.isOk(), fits.isErr() ? fits.error : '')
})
