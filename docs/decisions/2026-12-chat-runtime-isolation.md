---
title: Give every chat its own runtime
description: Decision record for naming each chat's runtime by its own ID and giving older issue chats empty runtimes.
status: decision
owner: "@devrapture"
last_reviewed: 2026-12-25
---

**Date:** 2026-12-25. **Outcome:** proposed in PR [#670](https://github.com/Flow-Research/garden/pull/670) for issue [#664](https://github.com/Flow-Research/garden/issues/664). The current behavior is described in [Chat](../concepts/features/chat.md) and [The agent runtime](../concepts/architecture/agent-runtime.md).

## Context

A chat's messages live in a `ChatSubAgent` facet named by `chat_thread.runtime_key`. Issue chats used the issue ID as that key. Two members who chatted about one issue with one agent could therefore share a facet, its transcript, and the identity its tools acted with.

## Decision

- `runtime_key` always equals `chat_thread.id`, enforced by a database check. Every lookup uses that exact ID.
- The server creates chat IDs, because an ID chosen by the caller could name a facet that another chat left behind.
- A chat stays with its agent. The facet lives under that agent's `AgentDO`, so an issue that moves to another agent gets a new chat.
- Issue runs do not act through a chat. A document tool that an issue run calls finds no chat and returns an error. It used to act as the owner of whichever chat shared the issue's key.

## What migration 0089 does to older chats

- Every chat that ran on an issue's facet gets an empty one, because the old one could hold several members' messages. A plain chat that was later linked to an issue already had its own facet and keeps it. Titles and issue links remain. The old messages stay in Durable Object storage, as [known gaps](../reference/known-gaps.md) records.
- Chats whose own ID named an issue facet get a new ID. Their documents, approvals, ratings and Decide runs move with them.
- A Decide run that finishes after the new Worker is live delivers its answer to the chat's new facet, because delivery reads the current chat from the run. An answer the old Worker delivers before or during the migration stays in the old facet with the rest of that history. Between the migration and the deploy, the old Worker cannot deliver to a chat that got a new ID. If its retries run out before the deploy, the answer is not posted. The result stays on the run's row.

## The old Worker can still accept a chosen ID

Between the migration and the deploy, and after a rollback of the code alone, the old Worker accepts an ID from the caller. A member who sends an issue's ID as the ID of a plain chat would get a chat on that issue's old facet. The database checks do not catch this, because the chat has no linked issue. Deploy right after migrating, and do not roll back the code alone. After the deploy, this query must return no rows:

```sql
SELECT t.id FROM chat_thread t JOIN issue i ON i.id = t.id;
```

Delete any chat it returns. The query does not find IDs of issues that have since been deleted.

## Alternatives rejected

- **Copy the old transcripts.** A shared transcript mixes several members' messages, so giving it to one member would show them the others'.
- **Keep the issue key and add the owner to it.** It needs a second kind of name and does not stop a caller from choosing one.
