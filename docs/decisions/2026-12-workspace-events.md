---
title: Workspace event stream
description: Decision record for a typed, append-only workspace event log with delivery rows and a Durable Object ticker.
status: decision
owner: '@Umoren'
last_reviewed: 2026-12-21
---

**Date:** 2026-12-21. **Outcome:** accepted. The design is issue [#580](https://github.com/Flow-Research/garden/issues/580). See [Workspace event stream](../concepts/features/workspace-events.md).

## Context

Features need to react to changes in other features without importing each other's write paths. Rows in an `*_outbox` table tied to one writer repeat the same delivery problem in each feature. Polling product tables for changes is expensive and misses deletions. Brain sync already proved a Postgres outbox with leased batches and a Durable Object ticker, but it is a projection of a few entities, not a general notification log.

## Decision

- Keep one append-only `workspace_event` log in Postgres. A producer inserts it in the same transaction as the source change, with a typed payload, an explicit scope, and a dedupe key.
- Declare every type in `packages/core/src/events/index.ts` with Zod. The producer validates the payload and type-specific scope, and the drain validates them again before handler dispatch. Database constraints check the registered type names and scope shape only.
- Create one `workspace_event_delivery` row per registered consumer in the event transaction. Consumers have their own `workspace_event_consumer` position. A new consumer starts at the log head; history is an explicit backfill.
- Lease deliveries with `FOR UPDATE SKIP LOCKED` and a lease token, run up to four handlers at once, retry temporary failures forever with exponential backoff, log `workspace_event.stuck` at ten attempts, and park only permanent failures.
- Never let a consumer position pass an unfinished or parked delivery. Event inserts lock consumer rows and clamp the position if a late commit lands below it. Pruning keeps 14 days of events and never removes rows above a consumer position or with an unfinished delivery.
- Run a separate `WorkspaceEventTicker` Durable Object on the Brain sync cadence, with the existing every-minute cron re-arming it. Do not merge the two tickers because their delivery state and failure responses differ.

## Consequences

Consumers cannot see an event before its source change commits, and a consumer failure rolls back the producer transaction when it runs in that same transaction. Delivery is at least once, so consumers must be idempotent by event id and re-read live state before side effects.

The delivery table grows with event volume times registered consumers and is pruned with the event. Each producer serializes briefly on the consumer rows, which is acceptable for the current event volume but can be revisited with an advisory lock or a different position scheme if it becomes contended.

Meeting notes are the first producer. It emits ready, detached, and deleted events from the existing `MeetingNotesChange` transaction handlers. The payload carries `modified_time` and `content_hash` instead of Brain `revision`, because a revision can change on an access-only update and drive timestamps can repeat.
