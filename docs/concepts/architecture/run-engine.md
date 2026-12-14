---
title: The run engine pairs Think submissions with Cloudflare Workflows
description: How Garden turns an issue_run or automation_run row into a durable, resumable, cancellable Think agent loop, and which work does not belong there.
status: current
owner: '@Umoren'
last_reviewed: 2026-11-27
---

Garden runs two product surfaces, issues and automations, through one durable executor. The engine turns an `issue_run` or `automation_run` row into a Think agent loop that survives Durable Object eviction, waits for people, and stops when cancelled.

## Three pieces, two owners

The engine has three parts:

- **Think** (`@cloudflare/think`) is the agent loop. It owns messages, tool calls, streaming, and a durable submission ledger: `submitMessages()`, `inspectSubmission()`, `onSubmissionStatus()`, and `cancelSubmission()`.
- **`RunWorkflow`** in `packages/agent-runtime/src/run-workflow.ts` extends `AgentWorkflow` from `agents/workflows`. There is one Workflow instance per run, and the instance id is the run id.
- **`AgentDO`** in `packages/agent-runtime/src/agent-do.ts` is the parent Durable Object. It hosts one Think facet per run (`IssueRunSubAgent` or `AutomationRunSubAgent`) and exposes the RPC methods the Workflow calls.

The Workflow owns durability: retries, durable waits, resume, cancel, and terminal bookkeeping. The facet owns live state: tools, MCP connections, and streaming. Neither owns both. That split is the main design choice, and every rule on this page protects it.

Run rows start in `startIssueRun` (`packages/server/src/issues/run-service.ts`) and `startAutomationRun` (`packages/server/src/automations/run-service.ts`). For the full code map, see the [architecture map](../../reference/architecture-map.md).

![RunWorkflow turn loop](../../diagrams/run-engine-turns.drawio.svg)

`RunWorkflow` runs each turn as a retried step, waits on a Think event instead of a DO timer, and then ends, waits for a person, or fails, based on the run status the facet writes.

## A run, turn by turn

A run moves through these steps:

1. **Start.** A server service inserts the run row, then calls `AgentDO.startIssueRunWorkflow` or `AgentDO.startAutomationRunWorkflow`.
2. **Create the Workflow.** The DO calls `this.runWorkflow('RUN_WORKFLOW', ...)` with the run id as the instance id. The instance id is the idempotency boundary. A duplicate create counts as success.
3. **Submit a turn.** `RunWorkflow.run()` loops up to `MAX_TURNS` (200). Each turn runs a `step.do` with `TURN_RETRIES` (3 tries, 5 second exponential backoff). The step calls `AgentDO.executeRunTurn` or `executeAutomationRunTurn`, which calls the facet.
4. **Hand the turn to Think.** The facet calls `this.submitMessages([message], ...)` with the submission id as the idempotency key and the run id in metadata. It returns at once instead of blocking until the turn ends.
5. **Wait durably.** If the submission is not already terminal, the Workflow calls `step.waitForEvent` on the event type `run-turn-complete-<submissionId>`, with every character outside `[a-zA-Z0-9_-]` replaced by `_`. Cloudflare Workflows rejects event types outside that set in production, and local miniflare does not check it. No timer or in-memory waiter exists in the DO. Each wait lasts at most 5 minutes, and after each one the Workflow reads Think's submission status. After 72 checks (6 hours) with no end, it fails the run with `turn_timed_out`.
6. **Wake.** When a submission ends, Think calls the facet's `onSubmissionStatus` override. The facet reads the run id from metadata and sends the event to the Workflow instance.
7. **Close the turn.** The Workflow calls `AgentDO.completeRunTurn` or `completeAutomationRunTurn`. The facet inspects the submission and writes the product status. An `error` or `skipped` submission fails the run. An `aborted` submission cancels the run if cancel was requested and fails it otherwise. A `completed` submission that leaves the run `queued` or `running`, with no Decide wait, fails the run with cause `turn_ended_without_resolution` and an `issue_run:failed` event. This covers a turn that stopped on a failed resolution tool, such as a `revise_work_product` database error (FLO-150).
8. **Branch on the status.** A terminal status (`succeeded`, `completed`, `failed`, `cancelled`, `blocked`, or `skipped`) ends the Workflow. An awaiting status (`waiting_for_input` or `waiting_for_approval`) makes the Workflow wait for a `run-control` event. An automation turn that returns `waitingOn: { kind: "decide_analysis", decideRunId }` makes the Workflow wait for `decide-analysis-finished:<decideRunId>`, bounded by `DECIDE_ANALYSIS_OWNER_WAIT_MS`, then run the next turn in resume mode. See [Decide](../features/decide.md#in-an-automation-the-run-pauses-and-resumes). Any other status means the run row is still live: the Workflow fails the run with cause `workflow_ended_with_live_run` before it ends, so an instance never completes while its run looks in progress.

9. **Hit the cap.** After 200 turns with no end, the Workflow reports `max_turns_exceeded`.

## Failure data stays typed at each boundary

Issue-run callers pass a `RunFailure` to `forceCloseFailed` and `failRunTurn`. The issue ledger stores the cause code in `issue_run.error` and the public failure in the event payload as `{ failure: PublicRunFailure }`. Raw runtime text stays in server logs. `toIssueRun` parses legacy row values and returns `failure: PublicRunFailure | null`; old unknown text becomes `unknown` copy. A `mark_blocked` resolution returns its agent-authored `blocked_reason` separately and does not create a failure.

## Token budget

A run may spend at most `RUN_TOKEN_BUDGET` total tokens (input plus output) across all of its turns. The constant lives in `packages/agent-runtime/src/run-token-budget.ts`. A per-step output cap does not bound a run with many steps, and each step re-sends the whole context as input, so input grows with step count.

The facet enforces the budget in two places:

- **Between steps.** A stop condition adds the tokens of earlier turns, read from the run's `usage_json`, to the steps of the current turn. Once the sum reaches the budget, the turn stops and the run fails with reason `run_token_budget_exceeded`. The AI SDK checks stop conditions only when the model asks to continue, so a turn that ends on its own, or on a terminal tool such as `create_work_product`, settles normally. A run can overshoot the budget by at most one step.
- **Before a turn.** The boundary guards fail a run whose recorded usage already meets the budget before a resumed turn starts.

`usage_json` is cumulative for the whole run. Each turn starts from the recorded usage instead of zero.
The shared `runUsageSnapshotSchema` validates every non-null value. A malformed value returns a run error, so the budget guard does not count it as zero spend.

The budget is 2,000,000 tokens. Ten local issue runs on DeepSeek V4.1 Flash through an OpenRouter endpoint, with no connectors, used 48k to 203k tokens each, with a median near 130k, in 2 to 8 steps. Each step sent about 22k to 25k input tokens. One full 30-step turn of a connector-heavy run comes to about 1.2M tokens. The budget is about ten times the largest measured run, so it stops a runaway loop but leaves room for a full turn plus a resume. At list price, 2M input tokens cost about $0.60.

## Output cap

Each issue and automation run step can generate at most 16,000 tokens. Thinking tokens count toward this cap. A 300-token cap produced an empty answer with finish reason `length` in the [step output measurements](../../../packages/agent-runtime/benchmarks/step-output/2026-11-26-deepseek-v4.1-flash-high.jsonl).

The largest measured normal step used 3,439 tokens. The [Agent SDK call budget test](../../../packages/agent-sdk-call-budget/README.md) measured 2.02 root Durable Object calls per streamed chunk. The step output measurements averaged about 3.5 output tokens per chunk. Cloudflare's 10,000-call limit allows about 4,950 chunks. At 3.5 output tokens per chunk, that gives a ceiling of about 17,300 tokens. The 16,000-token cap stays below that ceiling and above the largest measured normal step.

Recheck this cap after the Agents SDK 0.34 upgrade. The current call measurement uses Agents SDK 0.17.3.

## Two ledgers share one engine

The two surfaces keep separate ledgers and status words:

| Surface     | Ledger           | Statuses                                                                                                        | Pauses for people                                                                                                                                                             |
| ----------- | ---------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Issues      | `issue_run`      | `queued`, `running`, `waiting_for_input`, `waiting_for_approval`, `succeeded`, `failed`, `cancelled`, `blocked` | Yes, on a question (`waiting_for_input`) or a connector approval (`waiting_for_approval`, see [below](#connector-approvals-pause-an-issue-run)). `mark_blocked` ends the run. |
| Automations | `automation_run` | `pending`, `queued`, `running`, `completed`, `failed`, `cancelled`, `skipped`                                   | Not for people. A run can pause while a Decide analysis it started runs, and resumes when Decide finishes.                                                                    |

`pending` is only the `automation_run` column default. Runs are inserted as `queued` or `skipped`.

`TERMINAL_RUN_STATUSES` and `AWAITING_RUN_STATUSES` in `run-workflow.ts` are the union of both ledgers. One generic loop is simpler, but it means the Workflow does not check which statuses fit which run kind. Database check constraints and each facet's `completeWorkflowTurn` enforce that.

An automation run never creates an issue, never appears on the kanban, and never routes through `issue_run`. If an automation's task needs to touch issues, the automation does that through its own tools.

![Run states](../../diagrams/run-states.drawio.svg)

Each run moves through its own ledger's statuses. Agent tools write issue outcomes, and the automation facet or trigger writes automation outcomes.

## Resume and cancel are Workflow events

Both controls go to the Workflow instance keyed by the run id:

```ts
const instance = await env.RUN_WORKFLOW.get(runId)
await instance.sendEvent({
  type: 'run-control',
  payload: { kind: 'resume' },
})
```

A `resume` payload starts the next turn in resume mode. A `cancel` payload, or a wait that ends with no event, runs the cancel branch. `AgentDO.cancelIssueRun` and `AgentDO.cancelAutomationRun` also call `abortSubAgent` so that in-flight model and tool work stops at once instead of at the next Workflow step.

### Connector approvals pause an issue run

A connector tool that needs a person's approval writes a pending `permission_request` with the run id. Think then ends the turn with the tool call in `approval-requested` state and reports the submission `completed`. When the turn settles, `IssueRunSubAgent.holdForPendingApproval` (through `holdIssueRunForApproval` in `packages/agent-runtime/src/issue-run-approval-wait.ts`) moves the run from `running` to `waiting_for_approval` and appends `issue_run:approval_requested` with the ids of the pending requests. It runs in `finishSettledTurn` before the no-resolution nudge, and again in `completeWorkflowTurn`. A second hold leaves the run and its events unchanged. The Workflow then waits on `run-control` like a question.

`POST /api/permission-requests/:id/resolve` records the decision, then calls `resumeIssueRunsAfterApproval` (`packages/server/src/issues/run-service.ts`). For each run that raised the decided requests, it does nothing while any request of the run is still pending. Otherwise it appends an `issue_run:message` event with payload kind `approval_resolved` under the run's advisory lock, and sends a `resume`. That event lets a repeated or concurrent decision send only one resume.

The resume turn settles the wait in `executeWorkflowTurn` before it drives the model:

- Any denied request fails the run with `approval_denied`.
- A request still pending keeps the run in `waiting_for_approval`, and the Workflow waits again.
- When every request is approved, the resume prompt lists each approved call with its arguments, and the agent makes the calls again. The connector runtime lets an approved request through for the rest of the run that raised it. Outside that run, the same arguments are reused only within `PERMISSION_APPROVAL_REUSE_WINDOW_MS`.

A wait with no decision ends like any other Workflow wait: the cancel branch runs when the wait times out. The stale-approval sweep fails a run whose request is still pending 24 hours after it was raised, with `approval_stale`. Automation runs do not pause on approvals.

## Schedules start runs but are not the engine

`AutomationTriggerDO` in `packages/agent-runtime/src/automation-trigger-do.ts` owns schedule state. It computes the next fire time from the cron expression and time zone, and it sets a one-time Agents SDK schedule. When the schedule fires, it applies the automation's concurrency policy, inserts the `automation_run` row, and calls `AgentDO.startAutomationRunWorkflow`.

Two policies work: `skip` and `replace`. The schema also lists `queue`, but `parseConcurrencyPolicy` rejects it as not implemented. Manual, webhook, and API runs skip this DO and join the same path at the `automation_run` row.

## Why Garden dropped its own waiters

Before Think had durable submissions, the DO waited in-process for a turn to finish, with timers and an in-memory callback map. Long tool calls could outlast that window while Think was still working. The current model removes that layer. Think's submission ledger decides whether a turn is done, `onSubmissionStatus` is the only wake path, and `waitForEvent` is the only wait. If a second recovery layer looks necessary, the cause is likely a gap in Think or Workflows that should be named and linked, not worked around.

## Pick the primitive by the job

Cloudflare offers several durable primitives. Garden uses each for one shape of job and does not merge them into one abstraction.

- **Workflows for product runs.** Issue and automation runs have run ids, database status, audit events, user-visible cancel, and durable waits on Think submissions. That is the job Workflows does.
- **Managed fibers for agent-local background work.** Work that belongs to one agent, must survive eviction, and is not a product run fits the Agents SDK fiber API: `startFiber`, `runFiber`, `inspectFiber`, `listFibers`, `cancelFiber`, `FiberContext.signal`, and `stash()`. Candidates include connector capability refreshes, cache builds, sandbox cleanup, and agent maintenance. Garden does not use fibers yet.
- **Sandbox preview tunnels for live previews only.** A sandbox quick tunnel shows a generated web artifact while the sandbox runs. It is not storage. Garden stores accepted artifacts separately.

Do not move issue or automation runs to fibers unless Workflows cannot meet a proven requirement.

## Design rules

These rules keep the split between Workflow and facet intact:

- Do not add a queue, dispatcher, or queue consumer between `AgentDO` and `RunWorkflow`. The run id as instance id is the idempotency boundary.
- Do not monkey-patch SDK lifecycle methods. Do not take a method off `this` and call it loose, because that drops the `this` binding.
- Do not rebuild a DO-local waiter or timeout. Use `submitMessages()`, `onSubmissionStatus()`, and `waitForEvent()`.
- Do not route automations through `issue_run` or model them as issues.
- If Workflow creation fails, fail that run's start in the ledger. Do not hide the failure behind a reconciler unless a linked Cloudflare platform gap requires one.
- Keep issue-run code and automation code separate. Share only product-neutral parts: `RunWorkflow`, model and tool setup, and MCP controller patterns.

Open work on the engine, such as the staging lifecycle proof and the `queue` policy, is tracked in [known gaps](../../reference/known-gaps.md).

The [agent SDK call budget test](../../../packages/agent-sdk-call-budget/README.md) counts root Durable Object calls for streamed text chunks with and without a viewer.
