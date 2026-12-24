---
title: Add a workspace event
description: Steps and checks for adding a typed workspace event and a server-side consumer.
status: current
owner: '@Umoren'
last_reviewed: 2026-12-21
---

For how the log, deliveries, and ticker work, read [Workspace event stream](../../concepts/features/workspace-events.md).

## Add an event type

1. Add the strict Zod payload schema and definition to `workspaceEventDefinitions` in `packages/core/src/events/index.ts`. Give every type a version suffix such as `.v1`. Add or extend a test in `packages/core/src/events/index.test.ts`.
2. Add the type name to the `workspace_event_type_check` constraint in `packages/db/src/schema/workspace-events.ts`, then run `pnpm --filter @garden/db db:generate` and commit the migration. Do not edit an existing payload field's meaning; add `.v2` when a rename, removal, or semantic change is needed and accept both versions until old rows are pruned.
3. Call `emitWorkspaceEvent` in the same Postgres transaction that makes the change. Keep the payload to ids and small values, not body text. Give the event a stable dedupe key; if the same content can legitimately arrive again after a detach or repair, include the attachment occurrence in the key.
4. Scope every event explicitly. An event without a valid scope fails the registry and the database check.

## Register a consumer

1. Add a `WorkspaceEventConsumer` to `workspaceEventConsumers` in `apps/web/src/lib/server/workspace-events/consumers.ts`.
2. Handle the event idempotently by event id. `handle(event)` has no acknowledgement step: the drain marks the delivery done in its own transaction after the handler returns. Commit the Postgres effect and an event-id deduplication record together, then let the drain acknowledge. Use the event id as the idempotency key for Workflow or Brain writes.
3. Re-read live state and verify access, attachment, and content version before an external effect. A stale delivery must not publish or restore a withdrawn change.
4. Throw `WorkspaceEventPermanentError` for failures that cannot succeed, such as invalid payloads or deleted workspaces. Other errors are retried with backoff and logged as stuck after ten attempts.

## Checks

- `pnpm --filter @garden/core exec vitest run src/events/index.test.ts`
- `pnpm --filter web exec vitest run src/lib/server/workspace-events/ticker.test.ts`
- Run the workspace events Postgres integration suite, then `pnpm exec oxlint`, `pnpm exec oxfmt`, `node scripts/verify-code-policy.mjs`, and `pnpm verify:docs`.

A new consumer starts at the head of the log. If it needs existing history, run a deliberate one-off backfill instead of moving its starting position.
