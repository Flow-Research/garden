# Blast radius

Pstack skill: `pstack:blast-radius`.

## What it checks

You find what the change can break outside its diff. That means callers, other code that reads the same data or format, permissions, data writes and migrations, and deployment targets. Then find the one fact the change is safe because of, and prove that fact by running code. A convincing list of callers is not the same as proof.

## When to apply it

Before you hand off any pull request. Apply it before design too, when a task makes a claim about existing code ("X already handles Y").

## Example that passes

`apps/web/src/lib/server/work-products.test.ts:366-399` (`runPrContract`) runs the real `scripts/verify-pr-contract.mjs` on the PR body that Garden generates. When the contract changes, this test shows straight away whether the PRs Garden opens will still pass.

## Example that fails

`scripts/verify-pr-contract.mjs:7-16` lists the required headings. `apps/web/src/lib/server/work-products.ts:1061` builds a PR body that has to match that list. Nothing in the contract script points at that second reader. Only the test above catches a mismatch, so a contract change made without running it breaks "Apply as PR".
