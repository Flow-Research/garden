# Understand before changing

Pstack skill: `pstack:how`.

## What it checks

Before you edit an area you don't know, you can say how it works: which module owns the behavior, what calls it, what it calls, and where its state lives. Naming the file is not enough. You need a mental model that predicts what your edit will do.

## When to apply it

Before you change code you have not worked in, and before you place new code in a subsystem whose boundaries you have not read.

## Example that passes

`packages/agent-runtime/fixtures/instrumented-worker.ts:56` says that the run lifecycle lives in `run-sub-agent-base.ts` and that `IssueRunSubAgent` inherits it, so the base must be instrumented before the issue facet. That order is only correct because someone traced the inheritance first.

## Example that fails

Before #582, `registerBrainRunHooks` in `packages/agent-runtime/fixtures/brain-run-suite.ts` had two `afterEach` hooks (lines 1165–1178 at commit `7aaaa44b`). Both printed the same failure diagnostics, so every failed case logged its worker output twice. A read of the hooks already in the function would have shown the existing one.
