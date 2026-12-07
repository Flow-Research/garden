---
title: Google Calendar meeting source
description: How Garden brings events from a personal Google Calendar into the Brain for invited workspace members.
status: current
owner: '@devrapture'
last_reviewed: 2026-12-07
---

Related issue [#512](https://github.com/Flow-Research/garden/issues/512).

## What the feature does

Connect your Google Calendar under **Connections** to bring qualifying events from your primary calendar into the Brain. In Chat, ask an agent with Brain access to search by the meeting title or attendee names. When the organizer has synced, each invited workspace member they list who has not declined can find the same Meeting. Otherwise, each guest gets access by connecting their own calendar.

## Why it works this way

Each member authorizes their own Calendar connection so Garden only reads calendars their owners opted to share. The sync uses the member's existing Executor connection to resolve the primary calendar with `calendars.get` and read its events with `events.list` and `events.get`.

Garden uses `gcal:<iCalUID>` for a one-off event and `gcal:<iCalUID>:<originalStartTime>` for a recurring occurrence. The recurring key uses the original start in UTC for timed events and the calendar date for all-day events. These keys deduplicate copies across calendars and stay the same when a recurring occurrence moves. Garden saves the source calendar fingerprint, the Google event ID and the canonical key before writing the Meeting. An ID-only cancellation can use that mapping even if the Meeting write stopped before saving its item ID.

## Scope

An event qualifies when its type is `default` or omitted, its syncing member has not declined, and the invite lists another person or includes Gemini notes. An attachment counts as Gemini notes when it is a Google Doc whose title starts with `Notes by Gemini`. This signal lets solo events qualify when the organizer shared the meeting link by hand.

Only the organizer and attendees on the invite count. Garden excludes room resources. Events with more than 50 eligible workspace members are skipped. If the organizer's copy of an existing Meeting exceeds that limit, Garden removes the Meeting and its attendee links.

## What the user sees

1. Connecting Google Calendar starts a sync. If you connected before Calendar sync was available, reconnect to start it.
2. The first sync reads events starting 90 days ago, with no upper time limit. Each occurrence of a recurring event is read separately.
3. Every 10 minutes, Garden checks for changes on connected calendars. A member's running sync finishes before another one starts. Incremental reads use the saved sync token for that primary calendar, and Garden imports only events inside the saved lower time bound. Events it already imported keep updating, even when they start earlier. A sync saves its next token after processing every page. If Google expires the token or the member connects a different primary calendar, Garden starts another full sync from 90 days ago. A full sync also rereads each linked event that Google did not list, including cancelled ones. It treats a deleted event as cancelled.
4. The organizer's copy sets the title, time and whole audience. A guest's copy changes only that guest's access, so a decline removes their own Brain link and access. If an existing Meeting has no eligible members left, Garden deletes it and keeps the event links, so an outdated page cannot bring back revoked access.
5. When a member's calendar copy is cancelled, Garden needs a saved event link for that copy to record the cancellation. Without that link, the member keeps access while another synced copy still lists them as eligible. If Garden has the link and knows another eligible copy is active, it removes the first member's access and attendee link. Garden remembers the cancellation until the first calendar reports an active copy again. When Garden records the cancellation of the last known active eligible copy, the Meeting stays available to its remaining audience. The summary reads `Cancelled` and the body starts with `Status: cancelled`. Garden clears that status only after rereading the syncing member's copy and finding it active.
6. If Google requires new authorization, reconnect Google Calendar in **Connections**.
7. With several Google Calendar connections, Garden syncs one calendar and stays on it. **Disconnect** removes all of them, so to sync another calendar, disconnect and then connect only that one.

## Where it lives

`apps/web/src/calendar-sync-workflow.ts` runs the sync after OAuth or a scheduled trigger. The reader calls Executor under the member's workspace and user identity. Postgres stores the active run ID, window and sync token in `calendar_sync_state`, and event-to-Meeting mappings in `calendar_event_link`. If the Workflow retries after saving a new calendar binding, it reuses the saved window and token for that calendar while it still owns the row. A decline can reconcile an existing Meeting by its canonical key when the event links are missing. A transaction-scoped advisory lock serializes writes of the same Meeting across calendars. Meeting writes check the active run ID and cursor under a row lock. A Workflow claims a member's row only when the previous run has ended. The claim is one conditional write, so when two Workflows start together, one gets the row and the other stops. When another Workflow claims that row, the old run can no longer write Meetings or update the cursor. See [Connectors](../architecture/connectors.md) and [Brain](../architecture/brain.md).

Calendar sync is off on the preview target, which shares staging's Postgres but has its own Executor credentials. Each failed attempt logs `calendar_sync.attempt_failed` with error types and codes, without Calendar content.

## Data and permissions

The Brain stores the title, event time and attendee names. Garden matches invite emails to workspace members by exact, case-insensitive equality, preserving Gmail dots and plus tags. The syncing member is included unless they declined. Accepted, tentative and unanswered invitations all count. A matched member appears by their Garden name. External guests appear by display name marked as external, or add to the guest count when unnamed. Invite emails are used for matching and event descriptions are omitted.

The Meeting's `members` scope lists the eligible workspace user IDs. A member or an agent reading with that member's Brain scope must be in the list. The sync uses the shared Person writer for member items and connects them with `ATTENDED_BY` via `linkItems` unless the guest list is hidden. External guests have no Person item.

A guest's copy can be edited privately or show only part of the guest list. If a guest syncs before the organizer, their copy supplies the first title and time and adds only that guest. Garden saves that title and time in `calendar_event_link`. While the guest is the only viewer, their later edits update the Meeting. When another guest joins, Garden restores the saved title and time, so private edits stay out of the shared Meeting. The organizer's copy replaces both.

To add someone to an existing or previously deleted Meeting, Garden reads a current Calendar copy. The organizer's copy decides when Garden can read it. Otherwise the new member's own active copy is enough. Access stays withheld until one of them confirms it.

When the organizer hides the guest list, the Meeting stores no attendee names or `ATTENDED_BY` links. Outdated guest copies cannot bring them back. Once a Meeting is shared, only the organizer's copy can show the list again. The `members` scope still controls who can read it.

If Google denies access to a copy or cannot find it, Garden treats it as unavailable. A temporary read error makes the Workflow retry the page. If retries run out, Garden marks the sync failed and keeps the previous sync token so the next run can process the page again.

## How to verify it

Follow the [Calendar meeting verification path](../../../.agents/skills/verify/features/meeting-source.md). It checks that two members find one shared Meeting by keyword, a third member cannot find it, and a decline revokes access on the next sync.

## Gaps and follow-up

- Disconnecting Calendar or leaving the workspace does not reconcile existing Meeting links, scopes or sync records.
- Fetching the attached Gemini notes and prompting for Google Drive are C7 part 4. Approval and workspace sharing are C7 part 5.
- Meetings match by keyword. Semantic search needs Meeting embeddings.
- Brain checks scope after ranking. A restricted Meeting can use a ranked result slot even when the viewer cannot see that Meeting.
- If the organizer has not synced, a shared Meeting keeps the first guest's title and time, even after a reschedule.
- A calendar email that differs from a Garden email does not match that member on other people's invites. When the organizer has synced, that member has no access. Support for extra member emails is separate work.
- Google can report the deletion of a single calendar's copy as `cancelled`. Garden uses the copies it has already synced to decide whether another eligible copy is active. [Google Calendar event status](https://developers.google.com/workspace/calendar/api/v3/reference/events#status)
- Local browser verification with two authorized calendars remains pending. The local Google OAuth client ID and secret were empty during verification.
