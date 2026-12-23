import assert from 'node:assert/strict'
import { it } from 'node:test'
import { ISSUE_RUN_CLEANUP_MS } from '../runner/issue-run.ts'
import {
  nightlyBudgetSchema,
  RESET_EXIT_WAIT_MS,
  RESET_TERM_GRACE_MS,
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

it('reserves the issue-run cleanup time in the step margin', () => {
  const accepts = (resetDeadlineMs: number) =>
    nightlyBudgetSchema.safeParse({
      GARDEN_EVAL_DEADLINE_MS: '240000',
      GARDEN_EVAL_POLL_INTERVAL_MS: '1000',
      EVAL_RESET_DEADLINE_MS: String(resetDeadlineMs),
      EVAL_SIGN_IN_DEADLINE_MS: '15000',
      EVAL_SIGN_OUT_DEADLINE_MS: '15000',
    }).success
  const largestReset =
    STEP_MARGIN_MS -
    RESET_TERM_GRACE_MS -
    RESET_EXIT_WAIT_MS -
    30_000 -
    ISSUE_RUN_CLEANUP_MS
  assert.equal(accepts(225_000), true)
  assert.equal(accepts(largestReset), true)
  assert.equal(accepts(largestReset + 1), false)
})
