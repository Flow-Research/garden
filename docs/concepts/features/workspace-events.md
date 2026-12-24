---
title: Workspace event stream
description: How Garden writes typed workspace events in the same Postgres transaction as the change and delivers them to server-side consumers.
status: current
owner: '@Umoren'
last_reviewed: 2026-12-21
---

## What the feature does

Feature code writes a typed event row when a workspace change commits. Registered server-side consumers read that log through their own delivery rows, so a slow or failing consumer does not hold up the product write. The first event type tells meeting extraction that saved meeting notes are ready, were detached from one meeting, or were deleted.

This is an internal server API. It does not replace the realtime WebSocket hub, audit logs, or Brain sync.

## How it works

- Producers call `emitWorkspaceEvent` inside the same Postgres transaction as the source change. The event row and one pending delivery per registered consumer commit together.
- Event types and payloads are declared once in `packages/core/src/events/index.ts`. `emitWorkspaceEvent` rejects an unregistered type, a missing scope, or a payload outside its Zod schema. The database also checks the registered type names and scope shape.
- Every event records its workspace and a scope: workspace, team, owner, or private. Event payloads carry ids or small values, never note bodies or other private content.
- A consumer is registered in `workspace_event_consumer`; a new consumer starts at the log head and gets only later events. Historical work uses a separate explicit backfill.
- `WorkspaceEventTicker` drains due deliveries every couple of seconds on `staging` and `dev`, with the every-minute Brain sync cron backstopping it. Consumers run concurrently, guarded by a lease token. Temporary failures keep retrying with exponential backoff and log `workspace_event.stuck` after the tenth attempt. Permanent failures, such as an invalid payload or a deleted workspace, park the delivery.
- A consumer's position never passes an unfinished or parked delivery. Event and delivery rows older than 14 days are pruned only below every consumer position and only when no delivery is still unfinished. Delivery rows cascade with their event.

## Meeting notes events

`meeting.notes.ready.v1`, `meeting.notes.detached.v1`, and `meeting.notes.deleted.v1` come from the transaction-local `MeetingNotesChange` handlers in `meeting-source/notes-change.ts`. A saved note writes one ready event per affected meeting, with `modified_time` and `content_hash` identifying the Drive version. A detach withdraws one meeting's attachment; a delete identifies the file so a consumer can withdraw every pending proposal for it.

Reconciliation emits a ready event only when it restores a missing `HAS_NOTES` link or an existing saved version gains a new attachment. Routine reconciliation, access-only updates, and empty placeholders emit nothing. Attachment occurrence counters live in `workspace_event_occurrence` and survive event pruning, so detaching and reattaching the same version is a new event, a no-op reset does not repeat a deleted event, and repeated saves in the same occurrence collapse.

## Scope

In scope:

- The append-only log, registered consumers, per-consumer delivery and position, retries, parking, pruning, and the ticker.
- The meeting notes producer and repair/detach/delete signals.

Out of scope:

- A UI or public HTTP API for events.
- Replacing Brain sync or the realtime hub.
- Automatic historical backfill when a consumer is added.

## Where it lives

Schemas live in `packages/db/src/schema/workspace-events.ts`. The shared registry is `packages/core/src/events/index.ts`. The producer, delivery drain, ticker, and meeting notes handler live in `apps/web/src/lib/server/workspace-events/`. The binding is `WORKSPACE_EVENT_TICKER`, declared in `apps/web/wrangler.jsonc` and `alchemy.run.ts` and exported from `apps/web/src/server.ts`.

See [Add a workspace event](../../guides/develop/add-a-workspace-event.md), [environment and bindings](../../reference/environment-and-bindings.md), and the [decision record](../../decisions/2026-12-workspace-events.md).

## How to verify it

- `pnpm --filter @garden/core exec vitest run src/events/index.test.ts`
- `pnpm --filter web exec vitest run src/lib/server/workspace-events/ticker.test.ts`
- The Postgres integration suite `apps/web/src/lib/server/workspace-events/workspace-events.integration.test.ts` covers atomic event and delivery writes, dedupe, rollback, delivery, retries, parking, positions, pruning, late commits, shared notes files, detach, reattach, and delete.

## Gaps and follow-up

- No production consumer is registered in this change. Meeting extraction registers its consumer when it ships; because a new consumer starts at the head of the log, historical notes need its explicit backfill.
- The meeting notes producer writes the event inside the notes checkpoint transaction. Restoring a missing Brain link writes its event after the Brain write, so a Postgres failure at that exact step can leave the link without a matching event until the next explicit backfill.
