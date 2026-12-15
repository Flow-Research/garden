# Prove it works

Pstack skill: `pstack:principle-prove-it-works`.

## What it checks

You check the real result directly: run the test, read the actual value, open the merged PR. A green typecheck, an agent's summary, or a log line you wrote yourself proves nothing about behavior. A failing check counts as proof only when it fails for the reason you predicted.

## When to apply it

Before you call any task done, before you report a merge or a deploy, and before you trust a number.

## Example that passes

`packages/agent-runtime/fixtures/instrumented-worker.test.ts:134-146` makes a real temp folder, runs the cleanup function from the failure path, and asserts that the folder is gone (`ENOENT`, line 144). #581 also showed that the test fails when the `rm` call is removed. So the test catches the leak it was written for.

## Example that fails

Before #581, the only cleanup tests were in `instrumented-worker.test.ts:104-131` (`temp folder plan`). They check what `tempFolderPlan` returns, not whether a folder is deleted. Those tests stayed green even with the `rm` call disabled.
