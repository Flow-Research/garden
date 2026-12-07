---
title: Google Calendar meeting source
description: How Garden brings events from a personal Google Calendar into the Brain for invited workspace members.
status: current
owner: '@devrapture'
last_reviewed: 2026-12-06
---

Related issue [#512](https://github.com/Flow-Research/garden/issues/512).

## What the feature does

Connect your Google Calendar under **Connections** to bring qualifying events from your primary calendar into the Brain. In Chat, ask an agent with Brain access to search by the meeting title or attendee names. Each invited workspace member who has not declined can find the same Meeting.

## Why it works this way

Each member authorizes their own Calendar connection so Garden only reads calendars their owners opted to share. The sync uses the member's existing Executor connection to resolve the primary calendar with `calendars.get` and read its events with `events.list` and `events.get`.

Garden uses `gcal:<iCalUID>` for a one-off event and `gcal:<iCalUID>:<originalStartTime>` for a recurring occurrence. The recurring key uses the original start in UTC for timed events and the calendar date for all-day events. These keys deduplicate copies across calendars and stay the same when a recurring occurrence moves. Garden saves the source calendar fingerprint, the Google event ID and the canonical key before writing the Meeting. An ID-only cancellation can use that mapping even if the Meeting write stopped before saving its item ID. Links without a recorded source are rebuilt when a full sync sees the event again.

## Scope

An event qualifies when its type is `default` or omitted, its syncing member has not declined, and the invite lists another person or includes Gemini notes. An attachment counts as Gemini notes when it is a Google Doc whose title starts with `Notes by Gemini`. This signal lets solo events qualify when the organizer shared the meeting link by hand.

Only the organizer and attendees on the invite count. Garden excludes room resources. Events with more than 50 eligible workspace members are skipped. If an existing Meeting exceeds that limit, Garden removes it and its attendee links.

## What the user sees

1. Connecting Google Calendar starts a sync. If you connected before Calendar sync was available, reconnect to start it.
2. The first sync reads events starting 90 days ago, with no upper time limit. Each occurrence of a recurring event is read separately.
3. Every 10 minutes, Garden checks for changes on connected calendars. Incremental reads use the saved sync token for that primary calendar, and Garden filters events against the saved lower time bound. A sync saves its next token after processing every page. If Google expires the token or the member connects a different primary calendar, Garden starts another full sync from 90 days ago.
4. When an attendee declines or is removed, the sync removes their Brain link and access. If an existing Meeting has no eligible members left, Garden deletes it.
5. When a member's calendar copy is cancelled, Garden needs a saved event link for that copy to record the cancellation. Without that link, the member keeps access while another synced copy still lists them as eligible. If Garden has the link and knows another eligible copy is active, it removes the first member's access and attendee link. Garden remembers the cancellation until the first calendar reports an active copy again. When Garden records the cancellation of the last known active eligible copy, the Meeting stays available to its remaining audience. The summary reads `Cancelled` and the body starts with `Status: cancelled`.
6. If Google requires new authorization, reconnect Google Calendar in **Connections**.

## Where it lives

`apps/web/src/calendar-sync-workflow.ts` runs the sync after OAuth or a scheduled trigger. The reader calls Executor under the member's workspace and user identity. Postgres stores the active run ID, window and sync token in `calendar_sync_state`, and event-to-Meeting mappings in `calendar_event_link`. If the Workflow retries after saving a new calendar binding, it reuses the saved window and token for that calendar while it still owns the row. A decline can reconcile an existing Meeting by its canonical key when the event links are missing. A transaction-scoped advisory lock serializes writes of the same Meeting across calendars. Meeting writes check the active run ID and cursor under a row lock. When another Workflow claims that member's row, the old run can no longer write Meetings or update the cursor. See [Connectors](../architecture/connectors.md) and [Brain](../architecture/brain.md).

## Data and permissions

The Brain stores the title, event time and attendee names. Garden matches invite emails to workspace members by exact, case-insensitive equality, preserving Gmail dots and plus tags. The syncing member is included unless they declined. Accepted, tentative and unanswered invitations all count. A matched member appears by their Garden name. External guests appear by display name marked as external, or add to the guest count when unnamed. Invite emails are used for matching and event descriptions are omitted.

The Meeting's `members` scope lists the eligible workspace user IDs. A member or an agent reading with that member's Brain scope must be in the list. The sync uses the shared Person writer for member items and connects them with `ATTENDED_BY` via `linkItems`. External guests have no Person item.

To add someone to an existing Meeting's audience, Garden checks the organizer's current Calendar copy. Access stays withheld until the invitation is confirmed. A recoverable organizer read error makes the Workflow retry the page. If retries run out, Garden marks the sync failed and keeps the previous sync token so the next run can process the page again.

## How to verify it

Follow the [Calendar meeting verification path](../../../.agents/skills/verify/features/meeting-source.md). It checks that two members find one shared Meeting by keyword, a third member cannot find it, and a decline revokes access on the next sync.

## Gaps and follow-up

- Disconnecting Calendar or leaving the workspace does not reconcile existing Meeting links, scopes or sync records.
- Fetching the attached Gemini notes and prompting for Google Drive are C7 part 4. Approval and workspace sharing are C7 part 5.
- Meetings match by keyword. Semantic search needs Meeting embeddings.
- Brain checks scope after ranking. A restricted Meeting can use a ranked result slot even when the viewer cannot see that Meeting.
- A calendar email that differs from a Garden email does not match that member on other people's invites. Support for extra member emails is separate work.
- Google can report the deletion of a single calendar's copy as `cancelled`. Garden uses the copies it has already synced to decide whether another eligible copy is active. [Google Calendar event status](https://developers.google.com/workspace/calendar/api/v3/reference/events#status)
- Local browser verification with two authorized calendars remains pending. The local Google OAuth client ID and secret were empty during verification.
