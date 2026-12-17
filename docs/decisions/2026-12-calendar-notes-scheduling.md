---
title: Separate Calendar and notes ownership
description: How one Calendar Workflow can apply invite removals while a previous run retries notes.
status: decision
owner: '@devrapture'
last_reviewed: 2026-12-16
---

## Context

A notes page can spend longer than five minutes retrying a Doc. Waiting for the whole Workflow would delay invite changes. Skipping every other delivery could also miss the same hourly and daily slots indefinitely.

## Decision

One [Calendar Workflow](../concepts/features/meeting-source.md) handles both phases. The event claim checks the observed run ID and consults Cloudflare for a live owner only while the row is syncing. Saving the token ends that phase. An independent `notes_run_id` lets only one run refresh a member’s notes. The next event sync can start while that refresh is running. Only the notes owner may release its claim or advance progress. A later run can replace a stopped owner.

The scheduler supplies the delivery time. At notes claim, the Workflow compares `week_notes_through` and `full_notes_through` with the latest hourly and daily slots for the member. A full scan covers both. The Calendar account mirror’s update time records a reconnect even if its Workflow cannot start. A scan covers only its delivery time, so finishing late cannot acknowledge a newer reconnect or slot.

Migration 0080 starts existing calendars at rollout time to spread the initial checks. New calendars owe a full scan immediately. Neither path resets a Calendar token.

## Trade-offs

A page that cannot load leaves the scan due. A full scan also stays due if every Doc on a nonempty page fails after retries. Mixed results count as progress, and individual failures wait for the next eligible scan. This bounds repeated work on the wider scopes. The five-minute checks still share a delivery across members.

The [notes access rules](./2026-12-meeting-notes-access.md) still apply. A complete lead invite that shows a removal before the Meeting has changed also stops that refresh from exporting text under the old audience.
