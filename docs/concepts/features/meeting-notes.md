---
title: Google Drive meeting notes
description: How attendees read live Gemini notes and workspace owners and admins review a version for sharing.
status: current
owner: '@devrapture'
last_reviewed: 2026-12-14
---

## What the feature does

Garden reads Gemini notes attached to the confirmed lead copy of a [Meeting](./meeting-source.md), saves one live Brain Document per Drive file, and links it with `HAS_NOTES`. Only eligible attendees can find the live Document in the Brain. When several Meetings use the same file, you must be an eligible attendee of all of them. Workspace owners and admins can review pending notes in **Inbox** and share a snapshot with the workspace. [Part of #512](https://github.com/Flow-Research/garden/issues/512).

## Review in Inbox

Every workspace owner and admin gets **Meeting notes ready to share** when Garden saves a new version. Open it to check the notes and the titles and times of all affected Meetings. You can review a pending version even if you did not attend. That includes one-on-ones.

- **Approve** shares the reviewed version and all listed Meetings that still have the attachment. Members can find them in the Brain.
- **Reject** leaves existing access unchanged. Repeated syncs of the same version do not ask for another decision. Attaching that version to another Meeting asks for a new decision covering every attached Meeting.
- If someone else decides first or the notes change, reload **Inbox**. A reviewer cannot approve a newer edit from an older request.

After approval, edits update the live Document. The workspace keeps the last approved version until a reviewer approves a replacement. Attendees can see both Documents. If sharing fails after approval, Garden retries publication without asking for another decision.

## Finding and refreshing notes

The event attachment must be a Google Doc whose title ends with ` - Notes by Gemini` and has a file ID. `plan.ts` and the Drive reader share `isGeminiNotesTitle`. A title that merely starts with `Notes by Gemini` does not qualify. A non-lead guest’s private attachment cannot create a tracking row.

Postgres `meeting_notes` records the workspace, Meeting key and file ID, the lead member’s ID, calendar fingerprint and Google event ID, the Meeting start, a nullable Drive modification time and a `detaching` flag. It stores no notes text, titles or emails. A confirmed attachment is reserved before Brain writes so concurrent access reconciliation can see it. The same guarded transaction marks as detaching every attachment the lead copy dropped, and every attachment of a Meeting that no longer exists. Reconciliation leaves detaching rows out of audience calculations, then processes them to unlink their Documents. Refresh skips detaching rows, and a lead write that attaches a file again clears the flag. The Meeting writer’s final guarded transaction updates the lead columns and deletes the rows still marked detaching. A lead save that keeps the same attachments only refreshes these lead columns; it does not bump the Meeting version or force a notes rewrite. Workspace or lead account deletion cascades to these rows.

Editing a Doc does not update its Calendar event. After Calendar’s `finish` step saves the new sync token and marks the calendar idle, separate Workflow steps refresh rows led by the syncing member whose Meeting starts inside the 90-day Calendar sync window. A row saved before its start was recorded waits for the lead’s next save. Each step reads its own page of 50 rows and the workspace members, so step results stay small and a retry rereads current modification times. Within each page, Garden reads Docs sequentially to bound memory and attempts every Doc before retrying temporary failures. One bad Doc does not stop the others. When a page still fails after its Workflow retries, a separate step reads where that page ends and refresh continues with the next page. Notes failures never mark Calendar sync failed or roll back its token.

First Garden rereads the lead’s event and confirms that it is active and still carries the attachment. Otherwise it skips the read and lets Calendar sync reconcile the change. The Drive reader tries the lead first, then the other eligible attendees who still belong to the workspace. It reads the Meeting’s `attendeeUserIds` even when the Meeting is visible to the workspace. The reader opens an Executor session under each eligible member’s workspace and identity and uses only personal connections with `drive.files.get` and `drive.files.export`. Existing Google permissions are unchanged. [Connector architecture](../architecture/connectors.md).

## Owner and content checks

Drive metadata must identify the requested file as an untrashed Google Doc with a Gemini notes title. Before export, at least one visible owner email must equal the event organizer’s email, ignoring case. The organizer address comes from the fresh Calendar read and is never stored or logged. Google saves Gemini notes in the meeting organizer’s Drive. [Google Meet notes](https://support.google.com/meet/answer/14754931). Matching that owner stops the lead copy from pulling in a file that someone other than the organizer owns. It does not tie the file to this event: an organizer-owned notes file on the lead copy, including one from another of the organizer’s Meetings, is shared with this Meeting’s audience even when a member cannot open it in Drive. The organizer chose the attachment, so Garden trusts it as it trusts the invite list. [Meeting notes access decision](../../decisions/2026-12-meeting-notes-access.md). No visible owner or no match returns `unavailable`, including shared-drive files. Drive does not populate `owners` for shared-drive files. [Drive file metadata](https://developers.google.com/workspace/drive/api/reference/rest/v3/files).

An unchanged modification time skips export. Garden passes the row's saved modification time only when it equals the Drive version of the current Document's body; a missing Document, an unfilled placeholder or another body version forces an export. `unchanged` and `unavailable` preserve the last saved version. Temporary failures return a typed error for the Workflow step to retry. After export the reader reads the modification time again. If an edit landed during the export, the text has no known version, so the read fails with a typed error and the Workflow step retries it. The saved modification time only moves forward. Workflow step results contain no notes text, titles or emails.

## Saving and access

In this section, audience means the Meeting’s eligible attendees. The live notes writer calls `addItem` with type `document`, Note storage and canonical `{ type: 'gdrive', value: 'gdrive:<fileId>' }`. The Drive file name becomes the label and exported text becomes the body. The member whose connection read the Doc is the Human origin actor. The shared email pattern removes email addresses, including IPv4 and IPv6 address literals such as `ada@[192.0.2.1]`, from both label and body while preserving body line breaks. This path does not call `addText`, `index` or embedding services.

A new Document starts as an empty placeholder with a generic label, no body, and only the reading member in scope. Filling it reads the Document revision first, then the Meeting, confirms the row still exists and the reading member is still in the audience, and saves with `ifRevision`. `linkItems` creates `HAS_NOTES`. The modification time is saved last, after content and link, so a partial save causes a reread. Until text fills it, Meeting reconciliation can only narrow a placeholder and never links it, so it never shows other members that notes exist. If the reading member has left the audience by the time the fill retries, the save deletes the placeholder it created with a revision check, because no other save can share it. A placeholder another reader created is left for that reader to fill. A first export too large for Helix deletes the placeholder. If a restriction moved the placeholder to a new revision first, the delete retries from a fresh read. The Document’s `occurredAt` holds the Drive modification time of its body. Leads of different Meetings can export one shared file independently, so an export that is not newer updates scope and links but keeps the body.

When a Meeting update removes members, deletes the Meeting, or attaches a file that another Meeting already uses, Garden first saves the audience it is about to write as the Meeting's pending audience in `calendar_meeting`. That happens in the same guarded transaction as the version bump. It then narrows each attached Document to members who can read it now and are in every Meeting's audience, using the pending audience for this Meeting. Until the final guarded transaction clears it, every notes save intersects that Meeting's stored audience with its pending audience, or uses the pending audience if the Meeting is not published yet. A refresh that reads the old Meeting therefore cannot restore a removed member, and a new Meeting narrows a shared file before it publishes. This runs before the Meeting write, so a failure after it cannot leave notes readable by a removed member. A pending audience may belong to a save whose Meeting write is still in flight, so no other save widens or clears it early. A save that narrows the same Meeting intersects its audience with the pending one. A save that writes or deletes the Meeting first narrows notes to the pending audience, and only its final guarded transaction, after its own Meeting write, clears it. At that point any save that set the fence earlier fails its Meeting write on the Brain revision and starts over. A save that leaves the Meeting unchanged keeps the pending audience. A pending audience left by a failed attempt therefore keeps notes narrower than the Meeting until the next save that writes that Meeting. If nobody is left, the Document is deleted and the next refresh exports it again. Every Meeting update attempt then runs the same notes-access reconciliation after its Meeting write, even when that Meeting did not change or no longer exists. It reads the Document and its revision before the Meeting. It updates the Document scope with `ifRevision`; taking access away forces a new revision even when scope already matches. Conflicts restart from fresh reads, including a link or unlink whose Meeting or Document was deleted after those reads. A retry repairs an interruption between the Meeting write and notes reconciliation, including deletion.

Shared files use the intersection of all their Meetings’ audiences. If no members remain, Garden deletes the Document. A deleted Meeting’s rows are marked detaching, so its notes Document is deleted with a revision check unless another Meeting attaches the same file, which then sets the audience alone. The rows are removed once reconciliation finishes. A Meeting key that never published a Meeting, such as a reservation left by a failed write, is retired the same way on its next write. Whole-Meeting cancellation retains the notes, link and row. A save that unlinks a detaching row reads the ledger again before it finishes, skipped saves included, and restarts if a newer lead attached the file again meanwhile. Removing an attachment from an active lead copy unlinks it through `unlinkItems`, deletes the Document if no other row uses that file, and then removes the row. Brain’s live notes deletion matches only Note storage Documents with canonical type `gdrive`. It cannot delete snapshots or uploaded files.

Helix accepts at most 16 MiB for the complete serialized request, not just the text body. Garden checks the complete Document write request before sending it. Longer notes are rejected explicitly; the previous version and modification time stay intact. Notes are never silently truncated. When added members would push a saved Document past the limit, reconciliation keeps it for members who could already read it and leaves the new members out, so Calendar sync does not fail. [Helix request bound](https://github.com/HelixDB/helix-db/blob/v3.9.0/crates/server/src/lib.rs#L32).

## The meeting_notes ledger

The ledger tracks the attachments that control who may read a live Document.

- **Row creation.** The Meeting writer inserts one row per Meeting key and file ID in its first guarded transaction, when the confirmed lead copy's attachments differ from the attached rows. Re-attaching a detaching row clears `detaching` instead of inserting.
- **`lead_user_id`, `calendar_key`, `google_event_id`.** These name the lead copy that refresh rereads. The final guarded transaction rewrites them when the lead moves.
- **`occurred_at`.** This is the Meeting start from the lead copy. Refresh reads only rows whose start is inside the Calendar sync window, so a row with a null start is never refreshed until a lead save sets it.
- **`modified_time`.** Null means no exported body is recorded: the row is new, or the Document was deleted because no audience was left. When set, it is the Drive modification time of the last saved export. It only moves forward, and refresh skips export only when it equals the Document's `occurredAt`.
- **`detaching`.** The lead copy dropped the file or the Meeting is gone. Reconciliation leaves these rows out of audience calculations, then processes them to unlink the Document. Refresh skips them.
- **`calendar_meeting.pending_user_ids`.** While set, a save that narrows that Meeting's audience or fences a shared file is in flight. Every notes save intersects that Meeting's audience with it, or uses it alone if the Meeting is not published. Null means no save is pending.
- **Row removal.** The writer's final guarded transaction deletes the rows still marked `detaching`, after reconciliation has unlinked them. Deleting the workspace or the lead's account cascades to the rows.

A change to the ledger must keep these invariants:

- The ledger stores no notes text, titles or email addresses.
- Reconciliation leaves `detaching` rows out of audience calculations, then processes them to unlink their Documents. Refresh skips these rows.
- A pending audience can only narrow access. A save intersects its new audience with an existing pending audience, and only the save that writes the Meeting clears it.
- A row is reserved before any Brain write that could widen notes access, and a detach commits before reconciliation drops that Meeting's audience.

## Transactional notes changes

`apps/web/src/lib/server/meeting-source/notes-change.ts` exports `MeetingNotesChange` and the `meetingNotesChangeHandlers` list. The notes writer calls each handler inside the same Postgres transaction as the final ledger change. If a handler fails, the ledger change rolls back with it. Handlers write their own Postgres rows. Consumers that need content read the Brain using the canonical keys.

Each change carries `workspaceId`, the live `fileKey` (`gdrive:<fileId>`), `meetingKeys` and a `change` value. Only `saved` carries `modifiedTime`.

| Change | When it happens |
| --- | --- |
| `saved` | The writer records the saved Drive version after writing and linking the live Document. Its `occurredAt` identifies the version. |
| `detached` | The Meeting writer removes a dropped attachment in its final guarded transaction. Another Meeting still uses the file. |
| `deleted` | The last attachment goes away or the live Document loses its entire audience. An empty audience clears the modification time. It sends `deleted` even when no checkpoint was set, because a partial detach can leave a request for a Meeting whose reservation never saved text. |

An empty placeholder or a change to access alone never starts a review. A Brain `revision` can change on an access update, so it cannot identify a saved Drive version.

## The meeting_approval ledger

Each request records a workspace, a file, a Drive `modified_time` and the Meeting keys attached at review creation. Rows marked `detaching` are excluded. One partial unique index permits at most one `pending` request per workspace and file.

- Replaying a save for the same version and Meetings creates no duplicate. A later Meeting attaching an approved file requires another review before it can be shared. Every Calendar save that carries a Meeting's attachments checks review coverage for each attached version, so a retry after a committed reservation still requests the review.
- A newer version supersedes the pending request. It also supersedes an unpublished approval for text that the live Document no longer holds. The transaction that marks an attachment `detaching` takes the file lock and supersedes a pending request that lists the departing Meeting, so no later claim can cover it if Calendar restores the attachment. It issues a new request for the same version to the Meetings still attached, unless a request or decision on that version already lists them all. Deletion supersedes the pending request and any unpublished approval. Drive lets an editor set `modifiedTime`, so a later export could recreate the Document with other text at the same version. An empty-audience reset rereads the ledger under the file lock and restarts if a newer save committed, so it cannot supersede that save's request.
- The first reviewer to claim a pending request with the matching version sets `approved` or `rejected`, `decided_by` and `decided_at`. Garden archives the cards for all recipients. A reviewer whose claim loses gets 409 with the winning status. Requests are ordered by `seq`, an identity value each insert takes under the file lock, so the order follows the lock. Timestamps can repeat or move back.
- A Meeting is shared while an `approved` row with `published_at` set includes its key and the file is still attached. A newer pending or rejected request leaves that approval in effect.

The computed Inbox key is `meeting_approval:<id>`. The only field in `details` is `approval_id`. Postgres stores neither Meeting titles nor notes text. Inbox reads show a stored card only while its request is pending and the recipient is an owner or admin. Losing the role only hides a card, so an admin who is demoted and promoted again still sees pending requests. Inbox archives the card once the request is no longer pending. Approval cards have their own budget of 100 in the Inbox list, so a Calendar backfill cannot push other notifications out. Older requests past that budget wait for [#587](https://github.com/Flow-Research/garden/issues/587). Reconciliation writes a card only when it is new or has changed.

The review endpoint (`GET /api/meetings/approvals/$id`) checks the workspace and the current owner or admin role before reading the Brain. It returns content only for a pending request whose version matches the live Document. A stale review gets HTTP 409. A listed Meeting that Calendar reserved but has not yet written to Brain gets HTTP 503 while the request is still pending, so the reviewer can retry. The resolve endpoint (`POST /api/meetings/approvals/$id/resolve`) checks the role and workspace again and requires the reviewed `modifiedTime`. Before it records a decision it rereads the live Document, and returns 409 with the request still pending if Brain already holds a newer version. If sharing fails after the decision commits, it returns `{ "status": "approved", "deferred": true }`. Inbox closes the review and says that Calendar sync will retry sharing.

### Publishing and removing a snapshot

Publishing rereads the matching live version, copies its label, body and `occurredAt` into `gdrive:<fileId>#approved`, and records the reviewer and approval time as its Human origin. This `gdrive_approved` Document has `org` scope. Each approved Meeting still attached to the file gets a second `HAS_NOTES` link through `linkItems`. The live Document keeps its own `members` scope and link.

A transaction-scoped lock on the workspace and file serializes publishers. Helix can otherwise create two items for the same key. Garden sets `published_at` and uses the regular Meeting writer to apply `org` scope. The transaction commits only after the scope writes succeed. A failed write leaves the decision approved with a null `published_at`. After refreshing notes, the hourly Calendar Workflow retries those decisions using the same snapshot key. Each decision that still fails logs `meeting_approval.publish_failed` with its approval ID and waits for the next sync, without failing the step or the other decisions. A decision whose live Document no longer holds the approved version, or that has no attached Meeting left, can never publish, so publication marks it `superseded` and the resolve endpoint answers 409. The newer version's checkpoint requests its own review.

A decline removes the attendee link and live access. Whole-Meeting cancellation keeps both links and the snapshot. After a detach or deletion commits, Garden removes obsolete links and restores attendee-only visibility to any Meeting that has lost its last approved attachment. If the Meeting write fails after the detach commits, the next save of that Meeting restores it, even a guest save that changes nothing else. When no approved Meeting retains the file, `deleteItemByKey` removes the snapshot. See the [sharing decision](../../decisions/2026-12-meeting-approval.md).

A detached Meeting key stays on its approved rows until cleanup succeeds. It also stays on approvals superseded before publication committed, because a partial publication can leave a snapshot behind. A Workflow retry can then find the snapshot even after the attachment row is gone. An attachment still marked `detaching` counts as detached, so a save that restores it runs cleanup first. Cleanup removes that key so reattaching the file requires a fresh review. Restoring a `detaching` row also clears its checkpoint, so the next refresh re-exports the file and requests that review even if the live Document was deleted.

## Connecting Drive

In **Connections**, a member with a personal Calendar connection and no personal Drive connection sees **Connect Google Drive to bring in meeting notes** beside Calendar. Clicking installs Drive for the member, or opens an installed Drive so they can authorize or reconnect a personal connection. If the catalog failed to load, clicking retries it and reports a failure. Garden waits for connection data to load. Only a personal connection on the `google_drive` integration hides the prompt, because the notes reader uses only that integration’s tools.

## How to verify it

Follow the [meeting source verification path](../../../.agents/skills/verify/features/meeting-source.md). Run the reader and notes-sync tests for file filtering, owner matching, eligible-member order, modification times and content sanitization. Use real Postgres and Helix for access, deletion and interleaved saves; a mocked scope write cannot prove the revision boundary.

## Gaps and follow-up

- Refresh depends on the lead’s Calendar staying connected. Calendar lead replacement requires another member’s active copy to sync.
- Shared-drive notes are skipped because they expose no individual owner for the organizer check.
- Calendars synced before notes storage need a one-time full resync to discover older attached notes. Before [PR #530](https://github.com/Flow-Research/garden/pull/530), Garden did not detect real Gemini notes titles at all.
- Full Drive sync, other notes providers, embeddings and extracting follow-up actions are separate work.
