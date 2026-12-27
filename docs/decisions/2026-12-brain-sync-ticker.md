---
title: Brain sync ticker
description: Decision record for draining the Brain sync outbox from a Durable Object every 2 seconds, with the every-minute cron as backstop.
status: decision
owner: "@Umoren"
last_reviewed: 2026-12-14
---

**Date:** 2026-12-14. **Outcome:** accepted. The design is issue [#560](https://github.com/Flow-Research/garden/issues/560). See [Brain sync](../concepts/features/brain-sync.md).

## Context

People, teams, tasks and projects reach the Brain through the Brain sync outbox. Until now a change waited for the next cron drain: up to a minute on staging and up to 30 minutes on dev. In that window an agent could not find a task that was just created. Cloudflare Cron Triggers cannot fire more often than once a minute.

The six synced tables are written from 24 runtime files, plus Better Auth and database cascades. A design that needs code at every write site would miss some.

## Decision

- Add one `BrainSyncTicker` Durable Object per deploy target. It drains the outbox on an Agents SDK interval schedule of `brainSyncTickSeconds`: 2 on `staging` and `dev`, none on `preview` and `eval`.
- A drain claims batch after batch until nothing is due or 60 seconds have passed. The budget sits well inside the 600-second lease.
- Keep the cron as the backstop, every minute on `staging` and `dev`. Each run arms the ticker if needed, then drains.
- Writers take every advisory lock in one sorted pass at the start of their transaction, so more frequent drains do not cause `40P01` deadlocks.

The interval schedule replaces a ticker that re-arms itself with a one-shot schedule. The SDK keeps a one-shot's row while its callback runs, so a deduplicated re-arm from inside the callback would match the row that is about to be deleted. An interval schedule sets its next run when the callback ends, also after a failure. The SDK treats an interval job as hung after `hungScheduleTimeoutSeconds`, so the ticker sets it to the 600-second lease.

## Alternatives rejected

- **Drain after each save, through `waitUntil` or a Queue.** It needs code in 24 files and still misses Better Auth's own writes and cascades. It could be added later on top of the ticker.
- **Write to the Brain inside the save.** Saves would wait about 3 seconds for Helix and fail when Helix is down.
- **Read Postgres's change log.** It needs an always-running consumer, which Workers do not have, and it keeps Neon awake.
- **A cron below one minute.** Cron Triggers do not allow it.
