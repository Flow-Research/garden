---
title: Connectors run through Executor inside the Garden Worker
description: How Garden installs external integrations, gates their tools, and exposes them to agents through scoped Executor MCP sessions and the direct Decide path.
status: current
owner: '@Flow-Research/security'
last_reviewed: 2026-12-23
---

Garden has one application Worker. Executor v1.5.40 (`@executor-js/sdk` and its plugins in `apps/web/package.json`) runs inside that Worker. Executor handles the connector catalog, installation, OAuth, connections, execution, and hibernating MCP sessions. Garden API routes call the Executor SDK directly. The Worker also exports Executor's MCP session and execution-owner Durable Objects, bound as `EXECUTOR_MCP_SESSION` and `EXECUTOR_MCP_EXECUTION_OWNER` in `apps/web/wrangler.jsonc`.

There is no separate connector Worker, connector service binding, or MCP proxy Worker. Keeping Executor in-process means one deploy, one set of bindings, and no extra network hop for each tool call.

## Garden owns policy, Executor owns the engine

The work splits between the two like this:

| Concern                                     | Owner                                                 |
| ------------------------------------------- | ----------------------------------------------------- |
| Workspace and member identity               | Garden Postgres and the runtime identity resolver     |
| Permission grants, approvals, and audit     | Garden                                                |
| Provider policy and native tool definitions | Garden, in `packages/connectors/src`                  |
| GitHub App and Discord bot installation     | Garden                                                |
| Catalog projection and presets              | Garden, in `apps/web/src/lib/server/executor-engine/` |
| Provider catalog and OAuth connections      | Executor                                              |
| Encrypted provider credentials              | Executor                                              |
| Remote MCP, OpenAPI, and GraphQL execution  | Executor                                              |
| MCP session warm state                      | A scoped `ExecutorMcpSession` Durable Object          |

The native connector registry contains `discord`, `github`, `gmail`, `google-drive`, `google-calendar`, and `slack`. The curated Executor MCP catalogue also includes Workstream. GitHub and Discord are Garden-native: their tools run through typed Effect services in Garden. The other integrations run through Executor. Executor's `github-rest` and `github-graphql` presets stay disabled, so GitHub runs only through the Garden GitHub App installation (native tools and the Garden-hosted MCP server), never through sandbox HTTP or personal access token presets.

## State lives in three places

Executor stores integration and connection state in the `EXECUTOR_DB` D1 database and blobs in the `EXECUTOR_BLOBS` R2 bucket. Garden's Postgres database stores workspace product state: accounts and installations, capabilities, permission grants, approval requests, and tool-call audit rows. Durable Objects keep agent and MCP session state.

## Every tool has a risk class and a trust level

`packages/connectors/src/sdk.ts` defines four risk classes: `read`, `write`, `send_external`, and `destructive`. An agent's trust level for a tool is `auto`, `allow`, or `ask`. `packages/connectors/src/capabilities.ts` maps a risk class to its default trust and resolves the effective trust for a connection. Team agent policy can also require approval for a risk class, and it is checked before any rule that skips approval.

Capability sync stores every Executor tool with the curated risk class from the connector registry, raised from `read` to `write` when Executor marks the tool `requiresApproval`. Unclassified tools (no registry entry) default to `destructive` so they cannot run silently. Sync never lowers a curated risk class. Disconnect cleanup is scoped to the connection owner for personal accounts and to the workspace for shared connections, and it keeps `ask` grants. Resync refreshes connections and synchronizes capability risks, so a newly stricter classification resets looser grants. The runtime approval check fails closed: missing capability rows at call time require approval, and unregistered Executor slugs require approval using a generic shared capability row. Executor then checks each tool the code dispatches against the authority Garden sent with the call, and refuses any other tool ([permissions](../features/permissions.md#the-runtime-turns-trust-levels-into-approvals)). Executor receives tenant and member identity from Garden, and it never replaces Garden's workspace authorization checks.

## Each runtime gets its own Executor MCP session

Installed Executor tools reach an agent through one MCP server per runtime. `RuntimeMcpController.ensureProxyMcpConnections` in `packages/agent-runtime/src/runtime-mcp-controller.ts` registers that server for every chat facet and run facet.

The local server id is always `executor`, so Garden tool keys stay stable. The remote name that the Agents SDK uses to address the Durable Object carries the runtime identity. `buildExecutorMcpServerName` builds it:

```text
executor:<workspaceId>:<userId>:<agentId>:<threadId>:<issueId or "chat">:<runId or "session">
```

Two runtimes with different identities therefore never share an Executor session. If a facet wakes with an older registration under a different name, the controller removes it and adds the scoped one. The name is an address, not an access check. Garden still enforces permissions at its API and tool boundaries. The [scoped Executor MCP sessions decision](../../decisions/2026-10-scoped-executor-mcp-sessions.md) records why.

![Connector call path](../../diagrams/connectors.drawio.svg)

An agent's connector call passes Garden's trust check, then runs in the agent's own Executor session, which uses the stored credential to call the outside service.

The [meeting source](../features/meeting-source.md) also uses Executor from a Workflow to read Google Calendar as the connected member. A successful personal OAuth mirror starts the first sync, and a cron starts later syncs every five minutes. The Workflow resolves the primary calendar, reads its events and writes eligible Meetings to the Brain. After saving the Calendar token and returning its state to idle, separate Workflow steps refresh attached [Gemini notes](../features/meeting-notes.md) through the lead’s and current audience’s personal Drive connections. Metadata ownership must match the freshly read event organizer before text export. Calendar and notes have separate claims in `calendar_sync_state`. Notes retries leave the next event sync free to reconcile access. Hourly and daily scan checkpoints keep missed checks due. Postgres tracks file identities, modification times, organizers and decisions. Owners and admins outside the live audience can review only the version a common attendee submits. Sharing creates a separate Brain snapshot and grants no Drive access. After notes refresh the Workflow retries approved versions that still need publishing.

## Whose GitHub access a run uses

GitHub tools in a run come from the workspace GitHub App installation. They do not come from the member who triggered the run, and they do not come from the agent owner's personal GitHub account.

GitHub list and search tools return short items on both the native REST and hosted MCP routes. The shared field table is in `packages/connectors/src/github/list-results.ts`. It keeps page metadata and leaves out bodies and descriptions. Tools that read one item, such as `issue_read`, return it in full. The hosted `list_issue_types` and `list_issue_fields` also return their definitions in full, because no tool reads a single one.

The runtime identity for an issue run names the agent owner as `userId`. `IssueRunSubAgent.resolveMcpIdentity` in `packages/agent-runtime/src/issue-run-sub-agent.ts` reads `schema.agent.ownerUserId` for the run's agent. The triggering member is never part of that identity. When Abiola comments on or assigns an issue, the run still acts as the agent and its owner.

That `userId` matters only for OAuth MCP connectors. `listAvailableConnectorBindings` in `packages/server/src/connectors/availability.ts` filters OAuth `account` rows by workspace and user, but it filters `github_app_installation` rows by workspace alone. The GitHub binding's `accountId` is the installation id. `RuntimeMcpController.refreshGitHubHostedMcpTools` passes that installation id to the hosted GitHub MCP client, and native GitHub tools authenticate as the same installation. GitHub therefore sees every run as the Garden App acting on the workspace installation, with whatever repositories that installation can reach.

Per-agent permission grants still decide which of those tools an agent may call. Member GitHub logins (`github_identity`) are used only to map Garden people to GitHub assignees, not to authenticate.

## Workstream uses a personal Flow Identity authorization

[Workstream](../features/workstream.md) uses the existing Executor remote MCP flow at `https://workstream.flowresearch.tech/mcp`. Garden supplies a deployment-owned public application registration from `WORKSTREAM_MCP_CLIENT_ID`; Executor owns S256 PKCE, callback state, encrypted per-connection credentials, and refresh. Only Personal connections are permitted, while the public app registration is organization-owned. The exact resource, issuer endpoints, and configured client ID bind client reuse. Workstream uses no dynamic client registration.

Garden sign-in is unchanged. The invited Flow Identity account supplies an MCP audience credential; Workstream exchanges it server-side and retains all task and outcome authority. Chat and direct member calls are the first qualification surface. Issue runs still resolve the agent owner's `userId` as documented above; this connector does not change run authority. Deployment browser, refresh, and member-isolation proof remains pending in [known gaps](../../reference/known-gaps.md).

## Decide takes a direct path

Decide is an Executor integration with its own execution path. `apps/web/src/lib/server/executor-engine/direct-decide-mcp.ts` adds a `directDecideMcp` Executor plugin, and `registerDirectDecideTools` puts the Decide tools on the Executor MCP server.

When a Decide tool runs, the plugin resolves the saved OAuth token inside Executor. Then it calls `https://api.trydecide.ai/mcp` with the official MCP client instead of going through Executor's nested MCP transport. The token stays inside the Worker. `DirectDecideMcpSessionManager` keeps one MCP client per connection, so request ids stay unique across calls. It drops the client after any failed call or disconnect. Analysis calls are not retried, because a retry could bill twice.

The `analyze` tool does not hold the agent's turn open. It starts a durable Decide analysis Workflow (`apps/web/src/decide-analysis-workflow.ts`, ledger table `decide_analysis_run`) through `makeDecideAnalysisStarter`. That Workflow allows up to `DECIDE_ANALYSIS_TIME_LIMIT_MS`, one hour, per analysis. See [Decide](../features/decide.md) for the product side.

Garden uses one Decide path on purpose. Two production paths for the same call would make failures and billing hard to trace.

## Add a connector

To add or change an integration, follow [add a connector](../../guides/develop/add-a-connector.md).
