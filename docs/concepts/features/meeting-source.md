---
title: Google Calendar meeting source
description: Who can read a Google Calendar Meeting in the Brain before and after a workspace owner or admin approves sharing.
status: current
owner: '@devrapture'
last_reviewed: 2026-12-25
---

Related issue [#512](https://github.com/Flow-Research/garden/issues/512).

## What the feature does

Connect your Google Calendar under **Connections** to bring qualifying events from your primary calendar into the Brain. In Chat, ask an agent with Brain access to search by the meeting title or attendee names. When Garden can read the full invite, every matched workspace member who has not declined can find the same Meeting, even if only one guest has connected Calendar. When its lead invitation has Gemini notes attached, Garden also saves a linked Document through an invited member’s personal Drive connection. Only eligible attendees common to all Meetings that use a file can read its live notes in the Brain.

A workspace owner or admin can share the Meeting and a snapshot of the notes from **Inbox**. The workspace keeps the last approved snapshot while attendees see later edits in the live Document. An owner or admin who missed any attached Meeting can review only the version explicitly submitted by an attendee common to all of them.

## Why it works this way

Each member authorizes their own Calendar connection so Garden only reads calendars their owners opted to share. The sync uses the member's existing Executor connection to resolve the primary calendar with `calendars.get` and read its events with `events.list` and `events.get`.

Garden uses `gcal:<iCalUID>` for a one-off event and `gcal:<iCalUID>:<originalStartTime>` for a recurring occurrence. The recurring key uses the original start in UTC for timed events and the calendar date for all-day events. These keys deduplicate copies across calendars and stay the same when a recurring occurrence moves. Garden saves the source calendar fingerprint, the Google event ID and the canonical key before writing the Meeting. An ID-only cancellation can use that mapping even if the Meeting write stopped before saving its item ID.

## Scope

An event qualifies when its type is `default` or omitted, its syncing member has not declined, and the invite lists another person or includes Gemini notes. Garden skips events with no eligible member matched by email and reconciles any Meeting already imported for that event. An attachment counts as Gemini notes when it is a Google Doc whose title ends with ` - Notes by Gemini`, the same rule the Drive reader applies before reading notes. This signal lets solo events qualify when the organizer shared the meeting link by hand.

Only the organizer and attendees on the invite count. Garden excludes room resources. Events with more than 50 eligible workspace members are skipped. If the lead copy of an existing Meeting exceeds that limit, Garden removes the Meeting and its attendee links.

## What the user sees

1. Connecting Google Calendar starts a sync. If that sync cannot start, the calendar stays connected, Garden shows a warning, and the next scheduled run tries again. If you connected before Calendar sync was available, reconnect to start it.
2. The first sync reads events starting 90 days ago, with no upper time limit, 50 events per page. Each occurrence of a recurring event is read separately. Garden reads every page so the sync token covers the whole calendar, but it writes only events that start at most 30 days ahead. Google expands repeating events years ahead, and writing each of those would exhaust the run's subrequest budget. A full sync skips every event beyond that horizon, even one an earlier run linked; only a cancellation of a linked one is written. An incremental sync applies every change to a linked event, wherever it falls, so an attendee removed from a rescheduled Meeting loses access. An unlinked event is written once Google sends it again while it starts within the horizon, for example when Gemini attaches notes after the meeting.
3. Every five minutes, Garden checks for changes on connected calendars. Only one run at a time processes a member’s events. Once it saves its token, the next run can process changes even while the previous run retries notes. A calendar whose last sync failed or needs reconnecting retries only at the top of the hour; reconnecting starts a sync at once. Incremental reads use the saved sync token for that primary calendar, and Garden imports only events inside the saved lower time bound. Events it already imported keep updating, even when they start earlier. A sync saves its next token after processing every page. If Google expires the token, the member connects a different primary calendar, or their last sync finished 24 hours ago or more, Garden starts another full sync from 90 days ago. A full sync also rereads each linked event that Google did not list, including cancelled ones. It treats a deleted event as cancelled.
4. One lead copy supplies the title, time, and audience. When the lead records a decline or removes a member from a complete invite, Garden revokes that member’s live notes access and removes their attendee link. An incomplete invite cannot establish that another guest was removed. A decline on another copy can revoke only that member’s own access. A former attendee can still read anything shared with the workspace. If no eligible members remain, Garden deletes the Meeting and keeps the event links so an outdated page cannot restore access.
5. When Google reports a cancellation, the sync checks whether the Meeting is still active on another member’s calendar. If another copy is active, only the syncing member loses live attendee access and their attendee link. When Garden marks the Meeting cancelled, it keeps its audience and links. The summary reads `Cancelled` and the body starts with `Status: cancelled`.
6. If Google requires new authorization, reconnect Google Calendar in **Connections**.
7. With several Google Calendar connections, Garden syncs one calendar and stays on it. **Disconnect** removes all of them, so to sync another calendar, disconnect and then connect only that one.
8. With Calendar connected and no personal Drive connection, the Calendar card shows **Connect Google Drive to bring in meeting notes**. The action starts the existing personal Drive connection flow. Garden waits for connection data before showing it. A Workspace Drive connection, or a personal connection on another Drive integration, does not replace a personal `google_drive` one.
9. After a sync saves its token and returns to idle, separate Workflow steps check the lead’s attached notes for edits. Garden checks for edits about every five minutes for Meetings that started in the last four hours. If no text has been saved, five-minute checks continue for 24 hours after the start. The hourly check covers the last seven days and upcoming Meetings. The daily check covers the full sync window. A busy run defers wider checks to the next available run. See [Meeting notes](./meeting-notes.md).
10. In **Inbox**, an eligible attendee can choose **Request workspace sharing** or **Keep private** for the new version. Garden asks only when an attached Meeting started in the last 72 hours, or when the notes were already shared. Owners and admins who attend every attached Meeting get a review immediately. Others need a new submission for each edit. **Share with workspace** shares the listed Meetings and the reviewed notes with the workspace. **Keep private** leaves existing access unchanged. Both actions close the request for all reviewers. [Meeting notes](./meeting-notes.md#review-in-inbox) describes the card.

## Where it lives

`apps/web/src/calendar-sync-workflow.ts` runs the sync after OAuth or a scheduled trigger. After notes refresh, it runs one durable step for each queued notes version in `meeting_extraction`. `process-extraction.ts` reads the current Document, reuses findings after audience-only revisions, and submits Decision reviews through the existing Inbox proposal path. It skips a file linked to more than one active Meeting. Helix unavailability retries only that document step. Postgres stores extraction work in `meeting_extraction` beside the active run ID, Calendar links, Meeting versions, notes attachments and review decisions. The tables store no full notes body or emails. `meeting_extraction.findings` does keep the checked findings, which include quoted supporting passages and owner wording from the notes. Deleting the notes Document clears them, and deleting the workspace deletes the rows. An independent hourly cron calls `apps/web/src/lib/server/meeting-source/expire-access.ts` to check for expired access. The reader calls Executor under the member's workspace and user identity. If the Workflow retries after saving a new calendar binding, it reuses the saved window and token for that calendar while it still owns the row. A decline can reconcile an existing Meeting by its canonical key when the event links are missing. A Meeting save checks the active run ID and cursor before it changes the Brain. Each Calendar claim compares the run ID it observed, even when the row is idle. A separate conditional claim on `notes_run_id` serializes notes refreshes. The [scheduling decision](../../decisions/2026-12-calendar-notes-scheduling.md) describes the two scan checkpoints. When another Workflow claims that row, the old run can no longer start a Meeting save or update the cursor. See [Connectors](../architecture/connectors.md) and [Brain](../architecture/brain.md).

Calendar sync is off on the preview target, which is a disposable test target with its own Postgres database and Executor credentials. A sync that cannot start logs `calendar_sync.start_failed` with the error. Each failed attempt logs `calendar_sync.attempt_failed`, and a sync that runs out of retries logs `calendar_sync.failed`. These last two logs include error types and codes without Calendar content.

If the hourly query for stale calendar copies fails, the Worker logs `scheduled.job_failed` and the scan stops. If access expiry fails for one Meeting, Garden logs `calendar_access.expire_failed` with error types and codes but no Calendar content, then continues with the other Meetings. In both cases, the next hourly scan retries any access changes still needed. The hourly invocation has its own CPU budget and runs even if the five-minute scheduler fails.

## Data and permissions

The Brain stores the title, event time and attendee names. Garden matches invite emails to workspace members by exact, case-insensitive equality, preserving Gmail dots and plus tags. Accepted, tentative, and unanswered invitations all count. Google can identify the syncing member's decline even when their Calendar address differs from their Garden email. A matched member appears by their Garden name. External invitees, including the organizer, appear by display name marked as external or add to the guest count when unnamed. Invite emails are used for matching and event descriptions are omitted.

Calendar sync records eligible workspace members in `attendeeUserIds`. This list controls attendee access throughout the sync, including Drive reader selection, live notes access and expiry. A Meeting saved before the list existed has its attendance only in `members` scope, and sync reads that scope until the [attendee backfill](../../../.agents/skills/verify/features/meeting-source.md#existing-data) copies it. The sync uses the shared Person writer and reconciles `ATTENDED_BY` through `linkItems` and `unlinkItems`. External guests have no Person item.

The Meeting writer sets visibility on every save. By default the Meeting has `members` scope with the same user IDs as the attendee list. It gets `org` scope when a [published approval](./meeting-notes.md#the-meeting_approval-ledger) covers a file still attached to it. An owner or admin approves one version of the notes. Later Calendar changes to the title, time and attendees appear on the shared Meeting without another review. A new notes version needs its own review.

In the sync rules below, the audience means eligible attendees. Losing attendee access removes access to the live notes and to any unshared Meeting. It leaves workspace access intact.

The lead is the current workspace organizer if Garden can read their active synced copy. If that copy is unavailable, Garden keeps the member named in the Meeting's origin while that member still belongs to the workspace and their active copy is readable. Otherwise the syncing member's active copy becomes the lead. A connected organizer takes over as soon as their active copy is synced. If a lead declines, cancels, disconnects, or leaves the workspace, Garden can choose a new lead on the next sync of another member's copy.

Without a connected organizer, Garden trusts the lead guest's copy for the Meeting details and audience. A private edit on the lead guest's calendar can appear in the Meeting. Edits on other guests' copies leave the shared title and time alone.

Before adding anyone to an existing or previously deleted Meeting, Garden rereads Google Calendar. A non-lead grant needs an active copy for that member and confirmation from the lead's current invitation. A guest copy can have a hidden guest list, and Google can mark any copy's attendees as omitted. When the lead has either restriction, that copy only confirms access for its own matched member. Other members confirm their own access, and the Meeting omits attendee names from its body.

### How access expires on an incomplete guest list

An incomplete list cannot show who was removed from the invite. When Garden writes the Meeting from one, a member keeps access only if they still belong to the workspace and their own active copy synced in the last 24 hours. Everyone else loses access and their `ATTENDED_BY` link, including invitees who never connected Calendar. A calendar's first sync counts from when it started.

The hourly expiry scan applies the same limit when the event never changes. Every hour it revokes members whose copy has not synced for 24 hours, so access can last up to an hour past the limit. If nobody is left, Garden deletes the Meeting and keeps its event links. A connected calendar whose last sync did not fail gets up to 48 hours since it last synced, so a short outage in Garden does not revoke access that the next sync would confirm. A full sync that starts in that time gets 24 hours to finish. `calendar_meeting.attendees_incomplete` records which Meetings this covers. Meetings with a complete guest list keep the lead's audience.

Once a calendar syncs again, a fresh read of the member's own copy can restore access. A deleted Meeting comes back with a new item ID, so links to the old item are lost.

### How cancellation works

Google can report a single deleted calendar copy as cancelled. Garden needs a saved event link to handle that copy's cancellation. Garden rereads other members' linked copies that it has yet to record as cancelled. [Google Calendar event status](https://developers.google.com/workspace/calendar/api/v3/reference/events#status)

- If any reread finds an active copy, Garden removes only the syncing member's access and `ATTENDED_BY` link.
- If no reread finds an active copy and at least one confirms cancellation, Garden marks the Meeting cancelled and keeps its audience and links.
- If every reread is unavailable, Garden marks the Meeting cancelled only if the syncing member is the lead. Otherwise it removes only the syncing member's access and link.
- With no other copy to reread, Garden marks the Meeting cancelled if another linked copy is already cancelled or the syncing member is the lead. Otherwise it removes only the syncing member's access and link.

A declined copy counts as unavailable, as does a copy Google denies access to or cannot find. A temporary read error makes the Workflow retry the page. If retries run out, Garden marks the sync failed and keeps the previous sync token so the next run can process the page again.

Once the Meeting is cancelled, later cancellations keep its audience, links, and single status line. Clearing the status still requires a fresh Google read that confirms an active copy.

### How overlapping saves work

Several members can sync the same Meeting during the same five-minute interval. A Meeting save holds no database transaction open while it calls Google or Helix. Each save reads the published approval state and `calendar_meeting.version` with the Meeting, then decides what to change. Helix revisions and the calendar version detect conflicting writes and restart them from fresh reads. A save that takes access away also checks that no linked copy changed while it was deciding.

- Every save gives the Meeting a new `revision` in the Brain. Helix refuses to update or delete a Meeting whose revision has changed, and refuses to create one that already exists.
- `calendar_meeting.version` grows when a save takes access away, as a decline, cancellation, or deletion does. The version outlives the Meeting, so a save decided before a deletion cannot restore old access. A save that takes access away also checks that no linked copy changed while it was deciding.

Publishing an approval increments the same version and writes the Meeting through `updateMeeting`. The version check catches a sync that saw the old approval state but read the new Brain revision. The revision check catches one that read the old Meeting before publication.

Joining leaves the version alone, so guests who join together do not cancel each other out. While the version stays the same, a save that starts over reuses what it read from Google. After six retries it fails, and the Workflow retries the page.

### How notes follow access

Only the confirmed lead copy can add or remove a notes attachment. A non-lead guest’s private attachment is ignored. Calendar accepts a Google Doc whose title is the exact short Gemini label or ends with the full meeting-and-time title. Drive accepts only the full title ending and checks that a visible owner matches the event organizer. The event planner returns file IDs only for matching Calendar attachments; an attachment without a file ID cannot be fetched. A confirmed attachment is reserved in a guarded Postgres write before Brain calls so a concurrent Meeting update can discover it. The final guarded transaction completes lead identity and attachment changes and notifies [notes change handlers](./meeting-notes.md#transactional-notes-changes) before Calendar can save its next token.

Garden writes the live notes to Helix first. A separate Postgres transaction records the Drive checkpoint and supersedes stale [decision proposals](./brain-write-approval.md) and their unpublished jobs. If that transaction fails, the Helix write remains. Approval and publication still check the live revision, and reconciliation retries the cleanup. An audience change alone can replace the Brain revision without changing the Drive checkpoint. Detach and deletion retire all pending and approved but unpublished decisions for the file.

The same notes transaction records extraction work for new text hashes. A file gets its first extraction row only when its attached Meeting started in the last 72 hours. Later text versions can be recorded after that first eligible row. Audience-only revisions mark the current submitted row for resubmission, so Garden can restore eligible reviews from stored findings without another model call. The Calendar Workflow processes only queued and resubmit rows.

Every Meeting save attempt reconciles its live notes after writing the Meeting and before the final transaction, including unchanged and deleted Meetings. It reads each Document and its revision before reading the Meeting. It saves the Document’s current audience with `ifRevision`, or deletes a source Document whose Meeting is gone. Taking access away forces a revision write even if the stored scope already matches, so an in-flight notes save cannot restore the old audience. A conflict restarts from fresh reads using the Meeting writer’s retry. A save that removes members or attaches a file another Meeting already uses first stores its new audience as the Meeting’s pending audience, and narrows notes to it before writing the Meeting. Notes saves intersect with that pending audience until the save finishes, so a refresh that read the old Meeting cannot give access back. Another save keeps a pending audience it finds: it intersects its own narrowing with it, narrows notes to it before writing the Meeting, and clears it only after its own Meeting write. [Meeting notes access](./meeting-notes.md#saving-and-access).

Declines, invite removals, single-copy cancellations and access expiry narrow live notes before the Meeting write. A shared file’s live Document requires an attendee common to all linked Meetings. An empty intersection deletes the live Document.

Whole-Meeting cancellation preserves historical notes, attendee permissions, links and any published snapshot. Explicit permission changes and deletion still apply. Removing an attachment or deleting a Meeting removes its notes links. A surviving Meeting returns to `members` scope when it loses its last attachment with a published approval. Garden removes an unused live Document and deletes the snapshot when the last approved Meeting drops the file.

The [source check for extracted findings](./meeting-notes.md#checking-the-source-of-a-finding) requires a readable live Document on one active Meeting. A cancelled Meeting can retain its notes link for history. A file attached to several Meetings can still be readable, but the attachment alone cannot identify which Meeting a finding came from.

## How to verify it

Follow the [Calendar meeting verification path](../../../.agents/skills/verify/features/meeting-source.md). It covers invitees, an uninvited member, attendee submission, owner and admin review, edits after approval, and revocation.

## Gaps and follow-up

- A repeating meeting skipped because it started more than 30 days ahead appears only after Google sends it again while it starts within that horizon. If that occurrence never changes, it appears at the next full sync that runs after it enters the horizon.
- Far-future events that runs before the 30-day horizon already linked, some dated 2040, stay in `calendar_event_link` and the Brain until they are cancelled.
- Disconnecting Calendar or leaving the workspace does not immediately reconcile existing Meeting links, scopes, or sync records. A later sync of another copy can replace an unavailable lead.
- Notes refresh depends on the lead’s Calendar staying connected. A later sync of another member’s active copy can choose a replacement lead.
- Shared-drive notes are not imported because Drive does not expose an individual owner to match to the event organizer.
- Calendars synced before notes storage was added need a one-time full resync to discover attachments on older Meetings. Before [PR #530](https://github.com/Flow-Research/garden/pull/530), the attachment title check did not detect real Gemini notes.
- Meetings match by keyword. Semantic search needs Meeting embeddings.
- Notes saved for Meetings older than 72 hours at the file’s first saved version are not extracted. Garden does not backfill them.
- Brain checks scope after ranking. A restricted Meeting can use a ranked result slot even when the viewer cannot see that Meeting.
- A Calendar address that differs from a Garden email does not match that member, even on the member's own copy. Support for extra member emails is separate work.
- Local browser verification with two authorized calendars remains pending. The local Google OAuth client ID and secret were empty during verification.
