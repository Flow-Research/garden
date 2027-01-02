---
title: Chat opens one live connection per visible thread
description: How a chat thread maps to a Think facet, how the web app connects to it, and why only the visible thread and one prewarmed thread hold sockets.
status: current
owner: '@Umoren'
last_reviewed: 2026-12-25
---

A chat thread is a conversation between you and one agent. Its metadata lives in the Postgres `chat_thread` table. Its messages live in a Think facet, `ChatSubAgent`, under the agent's `AgentDO`. The facet is named by `chat_thread.runtime_key`, which always equals `chat_thread.id`.

## Each chat is private to its owner

The server creates every chat ID, because the ID also names the facet that stores the messages. `POST /api/chat/threads` refuses an ID from the caller, and database constraints refuse a key other than the chat's own ID (`chat_thread_runtime_key_is_id`) and a chat that takes its issue's ID (`chat_thread_id_is_not_issue_id`). Before it opens a facet, the Worker looks up that exact ID and checks its owner. The turn then uses the same owner's identity, Team policy, issue access and connectors.

Several members can each have a chat about the same issue with the same agent. Their messages, files and tools stay separate. Opening a chat for an issue again with the same agent returns your existing one, even if you archived it. If the issue has moved to another agent, you get a new chat with that agent, and the earlier chat stays in your list. A chat never changes agent, because its messages live under that agent's `AgentDO`. The web app opens a chat it already has in its cache without waiting for the server. It then refreshes the list. If you deleted the chat, unlinked it, or linked it to another issue in another window, Garden opens the correct chat for the issue and agent.

Migration `0089_chat_runtime_isolation` gave an empty facet to every older chat that ran on an issue's facet, because those could hold several members' messages. The chats and their issue links remain. Chats that used the issue ID as their own ID got a new one, so old links to them no longer open. A chat that already had its own facet keeps its messages, even if it was later linked to an issue it created. The [decision record](../../decisions/2026-12-chat-runtime-isolation.md) explains the choice and what to check after the deploy.

## The router decides which chat is visible

Chats are routes. `/chats` shows the composer for a new chat. `/chats/$threadId` renders `AgentInteractionScreen` for one thread, from `apps/web/src/routes/_authenticated/_app/chats.$threadId.tsx`. The router is the source of truth for the visible thread. No store or dock state competes with it.

Open chats appear as tabs above the content. `useSurfaceTabsStore` in `packages/app-state/src/surface-tabs/store.ts` keeps an ordered list of open tabs per surface and persists it per workspace, so a reload restores the strip. The store holds no routing logic. Selecting or closing a tab navigates the router.

## The visible screen owns the live connection

`useChatRuntimeConnection` in `apps/web/src/features/chat/chat-runtime-provider.tsx` opens the socket where the screen uses it. It connects in two parts:

- `useAgent({ agent: 'AgentDO', name: session.hostName })` reaches the agent's parent runtime.
- `useAgent` with `sub: [{ agent: 'ChatSubAgent', name: session.runtime_key }]`, passed to `useAgentChat`, reaches the thread's Think facet and its message stream.

Hidden and unopened threads hold no socket. Think keeps their messages durable, and they reattach when you open them. This keeps idle socket, facet, and MCP load low.

![One chat turn](../../diagrams/chat-turn.drawio.svg)

One chat message goes from the chat screen through the Worker and AgentDO to the thread's ChatSubAgent facet, and the reply streams back on the same socket.

## Sends wait for the first history sync

Think sends the thread history as a `cf_agent_chat_messages` frame when a socket connects, and `useAgentChat` applies that frame by replacing its messages. A message sent on a new thread before that frame arrived used to be replaced by the empty history and lost. `createHistorySyncGate` now holds sends until the first `cf_agent_chat_messages` or `cf_agent_stream_resuming` frame arrives. Later sends pass straight through.

## One unopened thread is prewarmed

`ChatRuntimeProvider` mounts once in `AppShell`. It claims a warm session through `useAgentSessions` (`apps/web/src/features/chat/use-agent-chat-sessions.ts`) and renders `ChatRuntimeWarmConnection` for it. That component opens the parent and facet sockets and calls `AgentDO.warmThreadRuntime`, so the next new chat starts without a cold facet.

The provider skips prewarming when the warm thread is already visible, or when you are on the `/chats` composer, which mounts the warm session itself. Without that guard, an idle new chat held two parent sockets and two facet sockets.

## Switching threads keeps the shell mounted

Switching chats changes the route and the session passed to `useChatRuntimeConnection`. The shell and the timeline component stay mounted. Avoid React `key` resets on `AgentInteractionScreen`, `ChatPanelInteraction`, or the virtualized timeline. Each one forces an expensive remount.

Some state belongs to one thread and resets when `sessionId` changes: approval errors, resolving and resolved approval IDs, retry flags, the document panel view, document edit statuses, and optimistic pending turns. That state stays local to `chat-panel-controller.tsx`. Moving it into a global store only to avoid remounts would leak it across threads.

## The server routes by facet, never by session swap

On the server, each thread is its own `ChatSubAgent` facet. Garden never switches one Think instance between threads by mutating `this.session`. The [agent runtime](../architecture/agent-runtime.md) page explains the facet model.

## Linked tasks add owner-visible context

Each turn reads the chat's current linked task and adds its UUID, identifier, title, status, and description to system context. The server checks visibility as the chat owner, using the same Team access rule as `read_issue`. A task the owner cannot see, or a missing task, adds no context. The description is capped at 1,000 characters, with `(description truncated)` added when needed. The context tells the agent to use `read_issue` for the full description. If the context lookup fails, the server logs a warning and continues the turn without task context.

## Chat hosts several feature surfaces

The chat timeline renders more than messages. Each of these has its own page:

- Document artifacts open in the chat document panel. See [artifacts](./artifacts.md).
- Decide analyses render as a status card. See [Decide](./decide.md).
- Tool approvals render inline through `use-tool-approvals.ts`. See [permissions](./permissions.md).
- Skills load on demand during a turn. See [skills](./skills.md).

## Tool failures name the action, not the exception

An expanded activity step shows a plain-language outcome, such as "Couldn't create calendar event." When the failure has a known recovery step, the copy names it: "You're out of credits to run this analysis. Add credits, then try again.", "Reconnect Google Calendar to continue." for an expired credential, "Garden doesn't have permission to do that in Google Calendar." for a missing scope, or "Google Calendar is rate-limiting requests. Try again in a minute." A 403 carries both meanings in Google's API, so the provider reason decides: wording about rate limits or quota names the limit, wording about scopes or permissions names the permission, and an unreadable reason stays neutral. The assistant receives that sentence plus a compact typed diagnostic (`kind`, `userAction`, and the provider message when the model can act on it: a rejected request, code that failed in the sandbox, a provider error with no status, a grant to explain, or a limit). Server errors that carry a status, parsing failures and transport noise stay in Debug mode and server logs. A failure the model cannot correct also ends tool use for the turn: a selected Decide call loses every tool for the next step, so the model writes the explanation instead of starting a second paid run, and another call on any other selected integration is answered with that same sentence, so the model does not retry or substitute a local analysis. A rejected or rate-limited call keeps its tools, because the model can correct it. A refusal Garden writes itself, such as a Team policy, an agent permission, or the turn's selected integration, appears in the timeline as that sentence; only raw exceptions stay hidden.

`executorFailureUserMessage` in `packages/agent-runtime/src/executor-codemode.ts` is the one source of the plain copy, the permission copy, and the recovery step. `extractMcpFailure` in `apps/web/src/features/chat/components/chat-message-model.ts` reads the runtime-written `userMessage` for the timeline and uses the same copy helper when no envelope exists. Returned failures, including content-only envelopes, are normalized with the plain sentence while the raw message stays in `structuredContent.error.message`, and provider text a shorter error message would hide is kept in `structuredContent.originalText`. The full tool result keeps the raw exception, stage, status and MCP code for Debug mode and server logs. The model-facing result carries the plain sentence plus the typed diagnostic, and the reply must not repeat it. A completed Executor run whose return value happens to contain `ok: false` is ordinary model data, not a failure; only the Executor envelope's `isError` or `status: 'error'` marks a failed Executor call, while native tools keep their own `ok: false` signal. Think converts saved history before `beforeTurn`, so `redactSavedExecutorFailures` re-applies that same model-safe result on the next turn and in issue or automation runs. It caps the rewritten text at Think's own tool-output budget instead of matching a truncation marker, because Think can clip a value structurally or replace it wholesale, so history never grows past Think's bound, and it matches repeated tool-call ids in transcript order. A failure with no returned envelope still names the action derived from the tool call, without showing raw error text in normal mode. With Debug mode on, the expanded step shows the raw details; without it, normal mode never does.

## A turn always ends with an answer

A chat turn may take 30 model steps, the same as a run. On the last step, Garden turns tools off and asks the model to answer with what it found, say what it could not find or check, and suggest one next step. A model that keeps calling tools therefore still writes a reply, instead of ending the turn empty when Think's step limit stops it. The rule lives in `chatFinalStep` (`packages/agent-runtime/src/chat-step-limit.ts`) and runs from `ChatSubAgent.beforeStep`. A Decide failure that removes tools takes precedence, and a tool waiting for approval still pauses the turn before any final step.

## Response ratings

Select Good response or Bad response under an assistant reply to save your
rating. You can switch ratings or select the same icon again to clear it.
Ratings are private to the thread owner and are restored when you reopen the
chat, including from another browser signed into the same account.

Garden records when a rating was first saved and last updated, along with the
model and telemetry trace IDs from the assistant reply when available. Replies
created before those IDs were recorded can still be rated.

## The composer offers featured apps to connect

A tray under the composer pill reads "Connect your apps" and shows the icons of featured catalog integrations that have no live connection yet. It is `composer-connect-apps.tsx`, passed to `Composer` through its `tray` slot. It reads the same cached queries as the Connections page, the featured catalog and the workspace connection snapshot, so it renders nothing until both are cached and disappears once every featured app is connected.

The tray keeps the featured catalog's order and leaves out connected apps, so the four icons are the first four unconnected ones. The server's featured catalog (`getFeaturedExecutorCatalog`) leads with Gmail, Google Calendar, Slack, Google Drive, Discord, Figma, GitHub, and GitLab, in that order, then lists the other featured apps by name. The Connections page Featured grid reads the same list, so both show the same order.

Clicking it opens a popover with one Connect button per app, or a bottom sheet on phones. Connect installs a Personal connection from the catalog's default source, the defaults the Connections page install drawer starts on. What happens next depends on the install response:

- `connected`: done, with a toast.
- `oauth_ready`: authorization opens in a popup, and chat stays in place. The popup's `executor-oauth` message refreshes the connection list.
- `authorization_redirect`: GitHub and Discord install on their own sites. GitHub returns to `/connectors` and Discord returns to `/home`.
- `credentials_required`, or an app whose setup was started and never finished: the popover sends you to `/connectors?connector_id=<slug>`, where the drawer collects the rest.

OAuth popups and full-page installs carry `workspace_id` because browser navigation cannot send the `X-Workspace-ID` header. This keeps authorization in the workspace where you clicked Connect, even if another tab switches workspaces. If you no longer belong to that workspace, Garden returns 403 and stops the install.

GitHub uses `connectorCallbackSearchParams` to return to the workspace that recorded the install. Discord includes the workspace from its signed state alongside the connection status on Home. Full-page OAuth flows such as Gmail in Inbox also return to Home in the workspace where authorization started.
