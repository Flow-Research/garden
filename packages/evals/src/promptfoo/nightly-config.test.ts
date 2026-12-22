import assert from 'node:assert/strict'
import { it } from 'node:test'
import { nightlyBudgetSchema, STEP_MARGIN_MS } from './nightly-config.ts'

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
