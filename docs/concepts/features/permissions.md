---
title: One permission story covers direct tools, codemode, and connectors
description: How agent permissions, capability risk classes, and trust levels decide whether a tool call runs, asks for approval, or is blocked, and the rules that keep approvals out of codemode.
status: current
owner: '@Flow-Research/security'
last_reviewed: 2026-12-18
---

An agent can act through direct tools, through codemode, and through connector tools that Executor serves over MCP. Approval behavior should not depend on which of those paths a call took. Garden is not fully there yet, but every path already reads the same two inputs: the agent's permissions and the capability's trust level.

## Agent permissions decide which tools exist

`AgentPermissionsSchema` in `packages/core/src/agents/permissions.ts` defines what an agent may use:

- `full_access` turns every limit off. It defaults to `true`.
- `allowed_tools` and `allowed_connectors` limit tools when they have entries. An empty list means no limit, because the agent settings UI never writes these lists.
- `allowed_skills` limits skills. Here an empty list means no skills, because the UI fills it.
- `approval_overrides` can set `send_external` and `destructive` calls to `auto`, which skips an approval unless a Team policy requires one. `manual` keeps the trust-level decision.

`evaluateToolPermission` is the single tool gate for chat, issue runs, and automation runs. `derivePermissions` merges an issue's `permissions_override` over the agent's permissions. If stored permissions cannot be parsed, the agent loses full access and every skill. Corrupt settings never grant more than an admin chose.

## Team agent policy is a second ceiling

A Team can cap what any agent does for its members. The runtime loads the policies of every Team the acting user belongs to and combines them strictest-wins. The acting user is the chat owner, or the user who started the issue or automation run.

- **Existence.** A tool exists only when the agent's permissions allow it and no applicable Team blocks its area, its connector, or its risk class. `evaluateRuntimeToolPermission` in `packages/agent-runtime/src/chat-permissions.ts` applies both, so a Team policy never grants a tool the agent lacks.
- **Approval.** A connector call needs approval when trust resolution says `ask` or any applicable Team marks its risk class **Approval required**. A Team rule wins over the agent's `approval_overrides`. Unknown Executor tools are treated as destructive by Team policy. The request records `permission_request.team_id`, and that Team's current owner may decide it alongside `permissionManage` holders.

[Teams](./teams.md#agent-policy-caps-what-agents-do-for-a-teams-members) describes the policy shape, the UI, and the approval routing.

## Connector installation requires current workspace authority

GitHub App and Discord bot callbacks verify signed state, then read the current membership of the actor in that state. The actor must still have connection-management permission in the workspace in that state. The callbacks use the same role policy as Garden's organization permission checks. A request header cannot select a different workspace for this check. Garden checks this authority before it calls the provider or writes the installation, callback record, capabilities, or grants.

GitHub keeps its session check outside the development environment. Discord uses verified signed state and does not require a browser cookie. These callbacks do not give authority to an agent or to task content.

## Default-agent recovery requires current creation authority

Workspace creation normally supplies the default Garden agent. Chat listing reads existing records and does not create agents or grants. Chat creation validates a selected issue or agent before it can request default-agent recovery. A selected existing agent does not require a new default.

When the default is missing, only a current workspace member with agent-management permission can repair it. The new default belongs to that authorized person. Members can use an existing default without changing its owner, settings or grants. The same rule applies when Brain file indexing needs a default agent for its audit. If recovery is denied, the indexed file remains, and Garden records the audit failure.

Recovery serializes concurrent attempts for the workspace. It writes the default and its initial grants in one database transaction. A failed grant write rolls back the new agent. Workspace creation uses the same lock and preserves a default that an authorized recovery already created. This repairs a missing default agent; it does not repeat all workspace setup or skill seeding.

## Capabilities carry a risk class and a trust level

Every connector tool is a row in the `capability` table (`packages/db/src/schema/capabilities.ts`). Its `risk_class` is one of `read`, `write`, `send_external`, or `destructive`. `packages/connectors/src/capabilities.ts` holds the shared trust rules. Its `defaultTrustLevelForRisk` gives `read` the default `auto`, `write` the default `allow`, and every other risk class the default `ask`.

Grants attach a trust level to a capability. `permission_grant` and `connection_grant` store `trust_level` as one of three values, enforced by a check constraint:

- `auto` runs silently. It is meant only for safe reads.
- `allow` runs without asking. Garden writes `tool_call_audit` rows only when a person approves or denies a request.
- `ask` creates a `permission_request` and waits for a person to decide.

Older planning documents used `ask_always`, `ask_on_risky`, and `never_ask`. Those names do not exist in the code. A future product setting for connector posture must compile down to per-capability `auto`, `allow`, or `ask` rows.

## Sync keeps history and follows risk changes

`apps/web/src/lib/server/capability-sync.ts` owns capability rows and the grants that hang off them. It never deletes a capability row: resolved requests and `tool_call_audit` rows keep pointing at it, so a tool that disappears or a connection that is removed leaves its history readable.

What changes when a tool's exposure changes:

| Change                             | Tool grants (`permission_grant`)                             | Open requests               | Capability row |
| ---------------------------------- | ------------------------------------------------------------ | --------------------------- | -------------- |
| Risk class rises                   | Grants looser than the new default are reset to that default | Approved and pending expire | Kept           |
| Risk class drops                   | Kept                                                         | Kept                        | Kept           |
| Tool disappears from the connector | `auto` and `allow` revoked for this workspace's agents       | Pending ones expire         | Kept           |
| Discovery returns no tools         | Kept                                                         | Kept                        | Kept           |
| Connection or integration removed  | `auto` and `allow` revoked for this workspace's agents       | Pending ones expire         | Kept           |

An `ask` grant survives every one of these changes. It is a restriction, so deleting it would loosen a `write` tool to its `allow` default when the connection returns.

An empty discovery result is treated as a failed discovery, not as every tool disappearing. Sync logs `capability_sync.empty_prune_refused` and changes nothing.

Sync never deletes `connection_grant` rows, so an agent's connection-level trust survives a removed connection and applies again after a reconnect. When a tool's risk rises, sync expires its pending requests as well, because they name the approver that the old risk called for. Sync also adds a stricter tool grant for each agent whose connection grant is looser, because a tool grant wins over a connection grant. Removing a personal account revokes tool grants only for agents owned by that member.

An approval without an `expiresAt` can be reused inside the 60-second reuse window. One with an `expiresAt` stops being reusable when that time passes, even inside the window. A pending request whose `expiresAt` has passed can no longer be approved. Capabilities are a global catalogue, so a risk rise resets every workspace's grants for the affected tools; removal and tool-disappearance cleanup only touch agents in the workspace that owns the connection.

## The runtime turns trust levels into approvals

`packages/agent-runtime/src/runtime-mcp-controller.ts` wraps each MCP tool with a `needsApproval` check. For a connector call, it looks up the capability's risk class, then takes the trust level from the agent's tool grant, else its connection grant, else the risk-based default that Executor and the Connectors page use (`resolveEffectiveTrust`), so read tools do not raise stale approval cards.

Executor tool calls are resolved to their connector first and checked the same way. The preflight check fails closed:

- **Unregistered Executor slugs** require approval, whatever grants exist. An approved call runs without a Garden connector mapping. Their shared catalog row is generic; the exact connector and tool names stay in the scoped permission request. One request covers every unregistered or Executor-owned tool in a call and names each of them, and neither the Inbox nor an approval card cuts that text.
- **Missing capability rows** at call time require approval, unless Garden's connector registry lists the tool as a `read`. A listed read is recorded as a read and follows the usual trust levels, so a connection that has not synced yet does not ask about plain reads.
- **Tools the connector registry does not list** are stored as `destructive` and ask by default. A person can still set `auto` or `allow` for one agent and tool on the Connectors page. A connection grant or an approval override does not clear them.
- **Hidden tools** (a call through a bracket, an alias, or anything other than the literal path) do not run and raise no card, because the card could not name what the person approves. The agent is told to call the tool by its literal path, which Garden can check.
- **Mixed calls** resume only after every approval for their outer tool-call ID is settled; one decision cannot release another pending capability action. One denial, one expired request, or one approval that a risk rise revoked settles the whole call as not approved. A chat card decides every request for its call, and a card that groups identical calls records a decision for each one. An Inbox card names one capability and decides only that request.
- **Executor's own tools**, such as `tools.executor.coreTools.connections.remove`, always require approval, and the request names the tool. Four read-only lookups do not ask, because they never reach a connected account: `tools.search`, `tools.describe.tool`, `tools.executor.integrations.list`, and `tools.executor.coreTools.connections.list`.

Reading the code decides when to ask. It is not the enforcement point, because code can reach a tool in ways that no scan of its source finds. Executor enforces the decision instead. With every `execute` call, Garden's runtime sends the literal tool paths that passed the check as trusted MCP `_meta.garden`. `guardExecutorDispatch` in `apps/web/src/lib/server/executor-engine/call-authority.ts` compares that authority with the real address of each tool the code dispatches. A tool outside it does not run, and the code gets `garden_approval_required`. A call with no authority can run only the read-only lookups.

Executor also has its own approval gate for tools it marks `requiresApproval`. An authorized tool passes that gate, because Garden already decided the call, so a person is asked once. A question that a tool asks while it runs is different: nobody has answered it, so it stays an Executor pause.

The model cannot self-approve an Executor pause. `ExecutorMcpSession.forwardModelResumeToOwner` returns `execution_forbidden`, and the model-facing `resume` tool never accepts an `action` or `content`. Chat message consent does not count. Garden does not yet serve the browser approval page that would record a human decision, so a pause fails closed with `user_approval_unavailable` and the tool gets no answer. The rest of the script can still finish, so the model gets the script's own result together with the names of the declined tools. The host declines consecutive pauses through the resume lifecycle; if a fourth pause remains, it is handed to the host's configured pause-cleanup lifecycle instead of being orphaned.

When several people must approve one call, the chat turn waits until the last request is settled. The person who settles it may do so from the Inbox, which does not notify the chat. The owner of the chat thread chooses **Approve** again on the card, and `POST /api/chat/threads/:id/tool-approval` returns the stored decision without recording a new one. Choosing **Deny** there never runs the call.

An Inbox decision on a request that has expired, or that someone else decided first, is not recorded. The API answers with a conflict, the card closes, and the person is told why.

The chat card also names every tool in the call. An approval surfaces in the chat timeline through `apps/web/src/features/chat/use-tool-approvals.ts` and in the Inbox as a `permission_request`. Approval decisions write `tool_call_audit` rows (`packages/db/src/schema/audit.ts`) through `apps/web/src/lib/server/permission-request.ts`, and the agent and connector activity routes read them. You manage grants on the Connectors page, `apps/web/src/features/connections/components/connections-page.tsx`.

![Permission decision](../../diagrams/permission-decision.drawio.svg)

Garden runs a connector call only when the tool gate allows it and the trust level or a person's approval clears it.

Executor failures and approval requests are separate outcomes. When a connector returns a failure, Garden gives the model a plain-language result, such as a permission or reconnect message. Garden keeps provider details in Debug mode and server logs. See [chat tool failures](./chat.md#tool-failures-name-the-action-not-the-exception) for the failure copy and diagnostic rules.

## Codemode and the container sandbox are separate surfaces

Garden has two ways to run code. They do not share files.

| Surface                 | Runtime                                                                 | Best for                                                                       | Storage                      |
| ----------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------- |
| Codemode `execute`      | `@cloudflare/codemode` in a Dynamic Worker through the `LOADER` binding | Bounded JavaScript that plans several file or tool steps                       | The Think workspace          |
| Container sandbox tools | `@cloudflare/sandbox` through the `Sandbox` binding                     | Shell, native binaries, package installs, previews, and long-running processes | The container's `/workspace` |

`createExecuteTool` builds the codemode tool in `packages/agent-runtime/src/chat-sub-agent-tools.ts` and `automation-run-sub-agent.ts`. The sandbox tools live in `packages/agent-runtime/src/sandbox-tools.ts`. The [execution runtimes](../architecture/execution-runtimes.md) page explains both.

Codemode matters for permissions because its inner tool calls are not outer model tool calls. AI SDK `needsApproval` never sees them, so a tool that may pause for approval must not be reachable only from inside codemode.

## Automations: run_id FK safety

Automations use a different run ledger than issues. The `permission_request.run_id` column references `issue_run.id`, so an automation run ID would cause a FK violation. The runtime verifies the run ID exists in `issue_run` before inserting a permission request. If it does not exist, `run_id` is stored as `null`. This means an automation's approved tool call is not scoped to its run — the approval reuses the 60-second window and matches by agent + capability + args instead.

The simplest safe behavior: an unapproved tool call in an automation never runs. The approval card surfaces through the same path, and it is decided by someone with `permissionManage` or by the owner of the Team whose policy held the request; owning the automation does not by itself authorize a decision. An automation does not wait for approval: when its turn settles with an unapproved tool call, the run completes from the assistant's final text, or fails with `no_output` when there is no text. No automation code path resumes a settled run from a later approval, so grant trust before relying on automation writes.

## The target is one policy module at the Executor boundary

The intended shape has five parts:

1. Every callable tool, local or MCP, has a risk class.
2. One shared policy module makes the decision for the runtime, Executor dispatch, UI inspection, and tests.
3. Enforcement stays at the Executor dispatch boundary, because Executor holds the upstream tokens.
4. Each execution surface exposes only tools whose effective policy is safe for it.
5. Every tool call is audited, including calls made inside codemode.

Open policy gaps are tracked in [known gaps](../../reference/known-gaps.md).

## Issue tools see the workspace as the chat owner does

The chat agent uses the chat owner's [Team issue access](teams.md#team-members-work-the-whole-team-board) for `list_issues`, `read_issue`, `read_run`, `post_issue_comment`, `assign_issue`, and `update_issue_status`. Workspace members can see workspace issues and the boards of Teams they belong to. Workspace owners and admins can see every Team issue.

Once the chat owner leaves the workspace, these tools can no longer see any of its issues, even if a Team membership remains. This applies to new calls in chats that are already open.

`read_run` checks the owner's access to the underlying issue on every call. An issue identifier selects the latest run. A run UUID selects that specific run. Both lookups return `Issue not found.` for a hidden or missing target, including after the owner leaves the Team or workspace.

`issueVisibilityFor` in `packages/server/src/issues/server.ts` reads the owner's workspace role and builds `teamIssueVisibilityCondition`. The issue tools apply it through `listIssues`, `readIssue`, and `resolveVisibleIssue`.

## Rules for permission changes

- Keep the schema and runtime names `auto`, `allow`, and `ask`.
- Never let a destructive tool run silently unless the code proves a safe exception.
- Do not hide approval-required behavior inside codemode. Expose actions that may pause for approval as direct outer tools.
- Keep connector token injection inside Executor. Agent Durable Objects never see upstream tokens.
- Use `better-result` for new TypeScript error handling.

## Brain grants for issue and automation runs

Issue and automation runs read the current agent permissions and issue override before each Brain operation. The check binds the run to its workspace, agent, owner, and originating runtime object. An exact agent ID takes precedence over a hostname. A hostname must identify one agent.

The runtime stores a record of the Brain tools exposed to a run in the run facet configuration. Before it resumes retained history or sends a summary to a separate write-back model, it checks that record against current permissions. Missing or invalid records cannot authorize retained history. Permission removal can therefore block a resume even when the next action does not call a Brain tool. The runtime retains the history for review; it does not rewrite it.

The record also stores the run owner's Teams at each Brain exposure. Every check loads the owner's current Teams once and refuses the history with `history_unverified` if the owner has left a recorded Team. The run stops instead of resuming with items from that Team, and the next trigger starts a new run that reads with the owner's current Teams. Leaving any recorded Team blocks the resume, even if the run read nothing from it. A record without Teams, saved before this check existed, cannot authorize retained history. Issue runs read with the organization audience, so their record always has no Teams. Chat threads have no such record yet ([#540](https://github.com/Flow-Research/garden/issues/540)).

An issue run can start with retained history that current permissions cannot verify. This happens when the facet has no audience stamp or provenance record, when its record belongs to another principal, or when a grant it records was removed. History from issue runs before the provenance record existed is the common case. The runtime does not resume that history. Instead, `AgentDO.executeRunTurn` moves that agent to its next context generation on the issue (the `issue_agent_context` row keyed by issue and agent) and starts the run once on a new, empty facet. The old facet keeps its history for review. Other agents on the same issue keep their own generation and facets, because each `AgentDO` holds its own facets. The run timeline shows an `issue_run:context_reset` event: "Started a fresh agent context. Earlier agent history on this issue could not be verified under current Brain permissions and is kept for review." The fresh context still receives the issue's description, comments, and work products from Postgres.

A write-back keeps the context generation of the facet that produced its summary. A later reset therefore cannot move write-back validation onto a new facet that has no provenance record. A context reset happens only when a run starts, never during a turn or on resume. Each run gets at most one reset. If the fresh facet also refuses, the run fails. Its failure reason is the fixed refusal message, because that message contains no transcript or Brain content. Other failures follow the failure-output rule below: they keep their original reason while retained-context authority holds, and become the fixed `brain_output_authority_denied` reason when it is unavailable.

Automatic issue context uses organization memory. Automatic context requires `brain_search`. A write-back run requires both read and write permission from its originating run. Each later Brain operation checks its own permission and the origin's retained-context grants again. Write-back repeats these checks before proposal deduplication and before it saves a proposal or writes a Brain item. Permission for `brain_search` and `add_to_brain` does not authorize content retained through a revoked `brain_neighborhood` or `brain_read_file` grant. These checks use the existing empty-list permission rule above.

An active issue or automation turn also checks its retained Brain grants before it dispatches any tool, records tool observations, or stores final output. This prevents a later action from copying context whose read grant was removed. A denial retains the transcript for review and stops the affected output. Workflow still owns run recovery.

Final analytics observations require the same fresh authority. Denied observations are discarded. Model-generation analytics for issue and automation runs contain metadata rather than prompts or results, because a provider callback can complete after a permission change. These rules do not recall requests already sent to a model provider or remove output published before the change.

Failure output uses the same authority check. If current retained-context authority is unavailable, Garden stores and sends the fixed `brain_output_authority_denied` cause instead of the runtime error. Issue-run records and events store the public typed failure; raw diagnostics stay in server logs. Workflow and run RPC errors keep fixed messages. Model-generation analytics use an explicit metadata list, fixed error text, and no exception autocapture for issue and automation runs.
