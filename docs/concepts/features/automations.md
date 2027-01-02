---
title: Automations are their own product surface with their own run ledger
description: How automations are modeled, how a trigger becomes a durable run, which concurrency policies work, and the rules that keep automations apart from issues.
status: current
owner: "@Umoren"
last_reviewed: 2026-12-25
---

An automation is a standing instruction for an agent: a prompt, an assignee agent, and one or more triggers. Each time a trigger fires, Garden records an `automation_run` and runs the agent through the same durable engine that issue runs use. The UI calls automations Workflows and shows them at `/workflows`.

Automations do not create issues to do their work, and they do not run through `issue_run`. That separation is the core design choice. An automation that ran as an issue would add a card to the board on every run and inherit the issue timeline, permissions, and review flow, none of which fit unattended work.

## Three tables hold the automation model

`packages/db/src/schema/automations.ts` defines the tables. The value lists live in `packages/db/src/schema/automation-values.ts`.

- `automation` stores the title, prompt and config, assignee agent, priority, status, concurrency policy, schedule, output, execution and notification config, and counters.
- `automation_trigger` stores one trigger's config.
- `automation_run` stores each execution attempt and its terminal result.

The vocabulary is:

```ts
automation.status: active | paused | archived
automation.concurrencyPolicy: skip | queue | replace
automation_trigger.kind: schedule | webhook | api
automation_run.source: schedule | manual | webhook | api
automation_run.status: pending | queued | running | completed | failed | cancelled | skipped
```

## Every trigger converges on one run path

Runs start in two ways. `AutomationTriggerDO` (`packages/agent-runtime/src/automation-trigger-do.ts`) owns scheduled triggers. Its `scheduleAutomationTrigger` method uses Agents SDK schedules to set one-time alarms for timezone-aware cron expressions, then schedules the next one. Manual and API starts go through `POST /api/automations/$id/trigger`, which calls `dispatchAutomation` in `apps/web/src/lib/server/automations.ts`. Both paths call the run service, which owns the concurrency decision. No route receives webhook triggers yet.

Both paths reach the same engine:

1. `packages/server/src/automations/run-service.ts` takes a transaction-scoped Postgres advisory lock for the automation, applies the concurrency policy, and creates the `automation_run` row in one transaction.
2. `AgentDO.startAutomationRunWorkflow` starts a `RunWorkflow` instance for a started run.
3. `RunWorkflow` calls `AgentDO.executeAutomationRunTurn` and `AgentDO.completeAutomationRunTurn` for each turn.
4. The turn runs in `AutomationRunSubAgent` (`packages/agent-runtime/src/automation-run-sub-agent.ts`). Its prompt states that the run is not an issue and must not create a kanban card.

The [run engine](../architecture/run-engine.md) page explains resume, cancel, and the shared status model.

Each run saves a timeline in `result_json.observability.trace`. It records turn starts, tool starts and finishes, step summaries, usage snapshots, and terminal status. A successful tool finish also saves `resultChars`, the length of its result as JSON. Entries hold no tool input, tool output or model text because workspace members can read `result_json`, and it outlives a revoked Brain grant. A failed tool saves only the error type; the message is in the Worker logs. The automation page shows the timeline when debug mode is on.

![Automation run](../../diagrams/automation-run.drawio.svg)

Every trigger, scheduled or manual, becomes one `automation_run` row and one `RunWorkflow` instance that runs the agent in `AutomationRunSubAgent`. No issue or `issue_run` is created.

## A crashed run ends as failed

A run's Workflow can fail, for example when the Agent Durable Object runs out of memory on every try, or cannot be reached at all. `RunWorkflow` then marks the run `failed` directly in Postgres, without calling that Durable Object, and throws the original error again so the Workflow instance shows as errored. The run shows why it stopped, and the next **Run now** is not skipped. A run that had already ended is left as it is.

## A cancelled run does not start another turn

A turn checks that its run is live when it loads, then marks it `running`. That write changes only a `queued` or `running` run. If the run was cancelled in between, for example by a `replace` policy, the turn stops before the model is called.

## The list shows each workflow's health from saved data

`apps/web/src/lib/api/automations-contract.ts` holds one Zod schema for each automations API response. Every route checks its value with `automationOk(schema, value)` before sending it, and the browser parses every response with the same schema. A response that does not match is shown as an error, not as missing fields.

The Workflows list row shows the title, the first line of the saved prompt (or of the system prompt when the prompt is empty), the agent it runs as, the next run in the schedule's time zone, and the last seven runs as squares. Each square has an icon and a text label as well as a colour. `apps/web/src/lib/server/automation-list.ts` loads triggers, the last seven runs, the newest finished run, and the newest scheduled run for the whole page in four queries.

Two filters come from saved data only:

- **Failing**: the newest run that reached `completed`, `failed`, or `cancelled` is `failed`.
- **Gone quiet**: the workflow is `active`, has an enabled schedule, and the schedule's most recent fire time passed with no scheduled run at or after it. Fire times from before the schedule's own `updated_at` do not count. Turning the workflow off or on and editing the schedule touch that field; runs and schedule fires never write the trigger row, so a manual run cannot hide a missed scheduled run. The rule follows each schedule's cron expression, so a weekly workflow is not quiet midweek.

Garden does not record whether a run did its job, so the list shows only the saved run status.

## One workflow's page shows its runs and setup

The workflow page has the on/off switch, **Edit** and **Run now** at the top. Below them is the run list, newest first. Each failed run names one reason, taken from its saved error type through `describeRunFailure`, followed by the suggested next step. Each run also shows its source, step count and token count from its saved usage. Side panels show when it runs, with each schedule and the concurrency rule; the instructions; and the token budget, which is `RUN_TOKEN_BUDGET`, with the share the last run used.

The page has no "What it can do" panel. A run's tool gate combines the agent's permissions (`evaluateToolPermission`), the tools that live connectors and Executor sources expose at run time, the GitHub closure controls in the execution config, and approval rules that #624 is still settling. The page cannot reproduce that from saved data without risking a panel that disagrees with the run.

## Only `skip` and `replace` concurrency work today

`startAutomationRun` in `packages/server/src/automations/run-service.ts` applies the automation's concurrency policy for every source: scheduled, manual, and API. Inside a transaction it takes `pg_advisory_xact_lock(hashtextextended(automation_id))`, checks for an active `automation_run`, decides whether to skip or replace, and inserts the new run. Because scheduled fires and manual triggers use the same lock, concurrent triggers serialize instead of both observing no active run. `AutomationTriggerDO` owns schedule state and delegates each fire to this service; it no longer applies policy or records skipped runs itself.

`skip` is the safe default: a new run is recorded as skipped while one is active. `replace` is also accepted: the transaction marks every live row for cancellation, and after commit each predecessor's runtime is aborted and Workflow signalled before the replacement starts. A row stays live with `cancel_requested_at` until its runtime abort succeeds, so a later dispatch retries an unfinished cancellation and a dispatch that arrives while an earlier replacement is cancelling waits for it; a superseded run never starts its Workflow. A failed runtime abort fails the replacement with `workflow_start_failed` and leaves the predecessor retryable. Each run is counted once in `run_count` when it reaches a terminal state, including replaced runs cancelled by the service. The schema allows `queue`, but `parseConcurrencyPolicy` rejects it with the `unsupported_policy` error "Automation queue concurrency policy is not implemented." Do not expose `queue` in the product until the runtime implements it end to end.

## The code is spread across four packages

| Concern | Path |
| --- | --- |
| Tables | `packages/db/src/schema/automations.ts` |
| Status, source, and trigger values | `packages/db/src/schema/automation-values.ts` |
| Run service | `packages/server/src/automations/run-service.ts` |
| Web helpers and API routes | `apps/web/src/lib/server/automations.ts`, `apps/web/src/routes/api/automations.ts`, `apps/web/src/routes/api/automations/` |
| Trigger Durable Object | `packages/agent-runtime/src/automation-trigger-do.ts` |
| Runtime facet | `packages/agent-runtime/src/automation-run-sub-agent.ts` |
| Parent runtime methods | `startAutomationRunWorkflow`, `executeAutomationRunTurn`, and `completeAutomationRunTurn` in `packages/agent-runtime/src/agent-do.ts` |
| Durable execution | `packages/agent-runtime/src/run-workflow.ts` |
| UI | `apps/web/src/features/automations` |
| Bindings | `AUTOMATION_TRIGGER` and `RUN_WORKFLOW` in `apps/web/wrangler.jsonc` |

## Rules keep automations apart from issues

- Do not create issues as automation orchestration.
- Do not route automation execution through `issue_run`.
- Do not add Cloudflare Queues between `AgentDO` and `RunWorkflow` without a proven platform gap.
- Do not revive the old `execution_mode = create_issue` assumption.
- If an automation must create or update issues, do it as explicit tool work inside the automation's prompt.

Open automation gaps, such as trigger hardening and staging proof of the run lifecycle, are tracked in [known gaps](../../reference/known-gaps.md).
