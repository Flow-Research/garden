# Remove slop

Pstack skill: `pstack:deslop`.

## What it checks

You read your own diff against `dev` and remove what was generated but adds nothing. Look for comments that restate the code or narrate its history, defensive checks on trusted paths, casts that escape the type system, deep nesting that early returns would flatten, and code that doesn't match the file around it. Behavior stays the same.

## When to apply it

Before you hand off a pull request, and especially after an agent wrote most of the diff.

## Example that passes

`apps/web/src/lib/server/work-products.ts:1050-1059` (the JSDoc on `buildApplyPrBody`) says what the code can't: which contract rules the generated body must meet, and why it says `INCONCLUSIVE`. It doesn't restate the template line by line.

## Example that fails

`scripts/verify-pr-contract.mjs:121` begins "Before this check, every bump failed the contract…". That sentence tells the history of a change. The root `CLAUDE.md` asks for history to go in the commit message, because a comment like this stops being true once the change merges. A second example is `apps/web/src/bones/registry.ts:28`, which uses `as unknown as` to escape a type mismatch. `pnpm verify:code-policy` keeps it in the baseline.
