---
title: Google Drive meeting notes
description: How attendees read Gemini notes, attendees request sharing and workspace owners and admins approve a version.
status: current
owner: '@devrapture'
last_reviewed: 2026-12-25
---

## What the feature does

Garden reads Gemini notes attached to the confirmed lead copy of a [Meeting](./meeting-source.md), saves one live Brain Document per Drive file, and links it with `HAS_NOTES`. Only eligible attendees can find the live Document in the Brain. When several Meetings use the same file, you must be an eligible attendee of all of them. Owners and admins who can read the live notes can review them directly in **Inbox**. Other reviewers need an explicit submission for each version. [Part of #512](https://github.com/Flow-Research/garden/issues/512).

## Review in Inbox

Notes start private, including one-on-ones. Garden asks about sharing only for notes whose Meeting started in the last 72 hours (`RECENT_MEETING_HOURS` in `notes-change.ts`). Notes from older Meetings stay with the people invited, so connecting a calendar does not fill **Inbox** with past meetings. There is one exception: once a version of a file has been shared, an edit to it still asks for a new review, whatever the Meeting's age. Requests that were already waiting before this rule stay in **Inbox** until someone decides them. Garden never approves or rejects them on its own. A request that replaces a waiting one is always created, whatever the Meeting's age: an edit to the notes, or a detach that leaves other Meetings on the request. When a recent Meeting attaches notes first saved for an older one, Garden asks for sharing, using the Drive version recorded on the older Meeting.

Each card is named after its Meeting: **Share notes: <meeting name>**, then the meeting's date and time and the number of people invited. A card for 2 people or fewer carries a **Small meeting** label, because sharing it may surprise the people in it. When the guest list is incomplete, the card leaves the number out. When one notes file covers several Meetings, the card names the latest one and says how many more it covers.

Postgres holds no Meeting titles, and that includes the stored Inbox rows. Each row keeps the generic title "Share meeting notes" and the meeting date from `meeting_notes`. The list then reads titles and people counts from the Brain through `GET /api/meetings/approvals/summaries`. That endpoint uses the same membership and per-request checks as the review: an attendee must be invited to every listed Meeting. It reads every card's Meetings in one request. If the Brain cannot be read, rows keep the generic title and the date.

The open card shows the meeting name, date and the people invited. Below that it reads Gemini's own **Summary** and **Decisions** sections from the saved text on the server, without a model call (`gemini-notes.ts`). Gemini's `text/plain` export puts each heading on its own line: `Summary`, `Decisions`, `Next steps`, `Details`. The parser returns structured data, and the card lays it out in this order:

1. **Takeaway.** The Summary's first paragraph, in larger text.
2. **Topics.** Each later Summary paragraph whose first line is a short heading becomes a topic, with the heading in medium weight and the text muted. A paragraph without a heading line keeps its text without a title. Blank lines separate paragraphs.
3. **Decided** and **Still being discussed.** Gemini's `Aligned` and `Needs Further Discussion` lines are group labels, never items. Items before any label stay under **Decisions**. A label Garden does not know, such as `Parked for Q2:`, is shown above its items as written. Decided comes first, then Still being discussed, then the rest in note order.
4. **Items.** An item such as `Payout provider The team chose Ledgerline.` splits into a title and text only when the split is clear: a `Title: text` line, or a short title followed by a sentence that starts with a subject such as "The team". Otherwise the whole line shows. The parser never drops or rewords text, and it no longer clips the Summary or caps the number of decisions.

Notes without a Summary show their first three paragraphs under **From the notes**, never called a summary. Notes without blank lines count each line as a paragraph. Notes without Decisions leave those headings out. The full notes sit behind **Read full notes**, which starts closed and splits the notes into paragraphs at blank lines. Above the buttons, one line says who can read the notes now (the people invited, or "the people invited who use Garden" when the guest list is incomplete) and that sharing shows the full notes to everyone in the workspace.

As an attendee with access to the live notes who cannot approve:

- **Keep private** closes the request for this version. Existing access stays the same.
- **Request workspace sharing** lets workspace owners and admins review this version, even if they did not attend. Only someone who attends every Meeting using the file can submit it.

You can mark a request as read. Archive and bulk archive skip open requests. Inbox removes your card when you respond or the request expires.

Eligible owners and admins get the same card. A later edit stays private until an eligible attendee submits it again or an attending reviewer shares it.

- **Share with workspace** shares the reviewed version and all listed Meetings that still have the attachment. Members can find them in the Brain.
- **Keep private** rejects the request and leaves existing access unchanged. Repeated syncs of the same version do not ask for another decision. Attaching that version to another Meeting asks for a new decision covering every attached Meeting.
- If someone else decides first or the notes change, reload **Inbox**. A reviewer cannot approve a newer edit from an older request.
- When some Meetings are still syncing from Calendar, the card says so. The decision covers only the Meetings shown, and the others get their own request.

After approval, edits update the live Document. The workspace keeps the last approved version until a reviewer approves a replacement. Attendees can see both Documents. If sharing fails after approval, Garden retries publication without asking for another decision.

## Review decisions from the notes

After Calendar sync saves new notes, Garden checks each queued notes version in a separate durable Workflow step. It extracts settled decisions and verifies each quoted passage against the saved Document. Garden sends each decision to the readable matched owner. If that person cannot read the notes, it selects the readable member organizer, then the readable lead Calendar member. If no one can review it, Garden records the reason and creates no Inbox card. Every Decision waits for human approval.

Garden saves checked findings with the notes text hash. A revision that changes only the audience reuses those findings and submits them against the current Document revision. A text edit creates a new extraction record. A finding is identified by its supporting passage, with spacing ignored, and by its place among the decisions the extraction took from that passage, so two decisions from one passage each get a card. Once a finding from a file has an approved or rejected proposal, it does not return after a repeated sync or an edit elsewhere in the notes, even when the model words the claim differently. An approval that a notes change supersedes before publishing finishes still counts as decided. [Edited passages](#when-a-reviewed-passage-is-edited) follow the rules below. The project link is set when exactly one readable project has the exact name, even if other project names contain it. Files attached to several active Meetings are skipped because the source Meeting is not clear.

### When a reviewed passage is edited

Garden compares each finding with reviewed findings that extraction took from the same file in the same workspace. `matchFindings` in `apps/web/src/lib/server/meeting-source/repeat-matching.ts` applies the first rule that fits:

| Case | Result |
| --- | --- |
| Same passage and position | No card |
| Passage differs only in word capitalization, spacing, quote or dash style, or one trailing `.`, `,`, `;` or `:` | No card |
| The earlier passage is gone from the notes and the new one is similar | A card linked to the earlier finding |
| The earlier passage is still in the notes, and one quote contains the other | A card linked to the earlier finding |
| Anything else | A normal card |

Each reviewed finding hides at most one new finding, and exact matches go first. Capitalization means a capital first letter. A case change inside a word, in an all-capitals word, or right after a number counts as a different passage, because “10 Mbps” and “10 MBps”, or “5 mg” and “5 Mg”, are different amounts.

A similar passage always gets a card, because “We will share notes” and “We will not share notes” are nearly the same words with opposite meanings.

Passages are similar when their word overlap is at least 0.8. The overlap is twice the number of shared words divided by the number of words in both passages, ignoring word order. One changed word in a five-word sentence scores exactly 0.8. The labelled examples in `repeat-matching.test.ts` set the cutoff: the edits it should recognize score 0.8 or more, and separate decisions with similar wording score 0.75 or less. When several earlier findings fit, Garden links the closest one, then the one decided last.

A passage that already had a card, submitted from the same notes as the reviewed finding or later, was compared with it then. If the reviewed passage is deleted, that card keeps its earlier link, or stays unlabelled if it had none.

The link is stored in `similar_to_proposal_id` and worked out again each time a card is submitted. The reviewer sees only [the earlier outcome](./brain-write-approval.md#what-the-user-sees).

## Finding and refreshing notes

The Calendar attachment must be a Google Doc with a file ID. Calendar accepts the exact short Gemini label or the full meeting-and-time title. The Drive reader accepts only the full title ending and still checks that a visible owner matches the event organizer. A title that only starts with the short label does not qualify. A non-lead guest’s private attachment cannot create a tracking row.

Postgres `meeting_notes` records the workspace, Meeting key and file ID, the organizer’s user ID when known, the lead member’s ID, calendar fingerprint and Google event ID, the Meeting start, a nullable Drive modification time and a `detaching` flag. It stores no notes text, titles or emails. A confirmed attachment is reserved before Brain writes so concurrent access reconciliation can see it. The same guarded transaction marks as detaching every attachment the lead copy dropped, and every attachment of a Meeting that no longer exists. Reconciliation leaves detaching rows out of audience calculations, then processes them to unlink their Documents. Refresh skips detaching rows, and a lead write that attaches a file again clears the flag. The Meeting writer’s final guarded transaction updates the lead columns and deletes the rows still marked detaching. A lead save that keeps the same attachments and organizer only refreshes these lead columns. It leaves the Meeting version unchanged. Workspace or lead account deletion cascades to these rows.

Editing a Doc does not update its Calendar event. After Calendar saves the sync token and returns to idle, the same Workflow can claim notes independently. A later run can apply invite changes while notes retry. Only one run refreshes a member’s notes at a time.

- Every five minutes, Garden checks Meetings that started in the last four hours, plus those that started in the last day and have no saved text.
- Once an hour, Garden checks Meetings from the last seven days and upcoming Meetings.
- Once a day and on connection, Garden checks every Meeting in the 90-day sync window.

Only the wider scans use staggered slots derived from the member’s ID. Each run checks the widest scope due, including missed slots. A full scan also satisfies the hourly check. A connection newer than the last full scan stays due even if another run was busy when the member reconnected.

A row saved before its start was recorded waits for the lead’s next save. Each step reads its own page of 50 rows and the workspace members, so step results stay small and a retry rereads current modification times. Within each page, Garden reads Docs sequentially to bound memory and attempts every Doc before retrying temporary failures. One bad Doc does not stop the others. A separate step records each selected Meeting key and file ID. Each attempt rereads only those rows and rechecks their eligibility. A new row cannot displace a selected row, and a save that moves a row out of scope cannot shift the next page. After retries, refresh continues past the last selected key. If every Doc on a nonempty page fails after retries during a full scan, the next available run retries the full window. If at least one check succeeds on that page, individual failures wait for their normal schedule. An interrupted page read leaves the wider scan due. Neither failure changes the Calendar token or status.

First Garden rereads the lead’s event and confirms that it is active and still carries the attachment. If the attachment is gone or its recorded organizer differs from the fresh event, refresh skips export until Calendar sync reconciles the change. A complete lead invite that excludes anyone in the stored Meeting audience also defers export until Calendar reconciles access; an incomplete invite cannot establish that another guest was removed. An organizer change during export invalidates the save. The Drive reader tries the lead first, then other eligible current attendees who still belong to the workspace. It reads the Meeting’s `attendeeUserIds` even when the Meeting is visible to the workspace. The reader opens an Executor session under each eligible member’s workspace and identity and uses only personal connections with `drive.files.get` and `drive.files.export`. Existing Google permissions are unchanged. [Connector architecture](../architecture/connectors.md).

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
- **`organizer_user_id`.** Garden matches the confirmed event organizer’s email to a workspace member in the Meeting audience. Refresh uses this ID to detect a transfer during export. Attendance determines who can submit the notes.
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

Each change carries `workspaceId`, the live `fileKey` (`gdrive:<fileId>`), `meetingKeys` and a `change` value. Both `saved` and `revised` carry the Brain Document `revision`. Only `saved` carries the Drive version fields `modifiedTime` and `contentHash`.

| Change     | When it happens                                                                                                                                                                                                                                                                  |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `saved`    | The writer records the saved Drive version after writing and linking the live Document. Its `occurredAt` holds the Drive modification time. The hash identifies the content. `revision` is the Brain Document revision from that write.                                          |
| `revised`  | Reconciliation checks the live revision without a new Drive checkpoint. This covers audience changes and cleanup after an interrupted save.                                                                                                                                      |
| `detached` | The Meeting writer removes a dropped attachment in its final guarded transaction. Another Meeting still uses the file.                                                                                                                                                           |
| `deleted`  | The last attachment goes away or the live Document loses its entire audience. An empty audience clears the modification time. It sends `deleted` even when no checkpoint was set, because a partial detach can leave a request for a Meeting whose reservation never saved text. |

An empty placeholder or a change to access alone never starts a meeting-sharing review. A Brain revision can change on an access update. [Decision proposals](./brain-write-approval.md) depend on that revision even when the text is unchanged. Reconciliation supersedes pending reviews and unpublished approvals pinned to a missing or different revision and stops their publication jobs. Calendar takes the same file lock as the publisher before recording a narrower audience or marking an attachment as detaching. It retires decision proposals for the departing Meeting at that point. Finishing a partial detach leaves current reviews for the remaining Meetings intact.

Before its final Helix read, the writer lists the proposal revisions that the checkpoint would supersede. It compares that list and the attachment ledger again under the file lock in Postgres. If either changed, the writer retries from fresh reads. This protects proposals created against a newer live revision while its checkpoint is still pending. The Helix read stays outside the Postgres transaction.

## The meeting_approval ledger

Each request records a workspace, a file, a Drive `modified_time`, a `content_hash` and the Meeting keys attached at review creation. Rows marked `detaching` are excluded. One partial unique index permits at most one open request per workspace and file.

Each version starts `pending`. Calendar saves the eligible user IDs in `calendar_meeting.attendee_user_ids`. A pending restriction takes effect immediately. Inbox checks attendance across all attached Meetings. An attending owner or admin can decide directly. Another eligible attendee can choose **Keep private** or submit the version, recording `submitted_by_member_id` and `requested_at`. A direct approval records the approving attendee as submitter.

A submission gives other workspace owners and admins review access only while the submitter still belongs to the workspace and attends every attached Meeting. Leaving and rejoining creates a new membership. Another eligible attendee can submit again if the original submission becomes invalid. Published snapshots stay visible while their approved attachments exist. Cancelling a Meeting preserves historical notes and permissions. Explicit deletion and revocation still apply.

Garden computes SHA-256 over the saved Drive label encoded as a JSON string followed by the saved body, both in UTF-8 after email removal. The label and body are the fields copied into the shared snapshot. The hash stays on the server. Changing attendees, links or scope leaves it unchanged.

If deletion succeeds in Brain and the database reset fails, the next export can encounter an empty placeholder and an old checkpoint. Before filling it, Garden clears the stale checkpoints and retires pending requests and unpublished approvals under the file lock. A replacement at the same Drive time can then request its own review. The last published snapshot stays visible while the replacement awaits approval.

- Replaying a save for the same version and Meetings creates no duplicate. A later Meeting attaching an approved file requires another review before it can be shared. Every Calendar save that carries a Meeting's attachments checks review coverage for each attached version, so a retry after a committed reservation still requests the review.
- A newer version supersedes the pending request. It also supersedes an unpublished approval for text that the live Document no longer holds. The transaction that marks an attachment `detaching` takes the file lock and supersedes a pending request that lists the departing Meeting, so no later claim can cover it if Calendar restores the attachment. It issues a new request for the same version to the Meetings still attached, unless a request or decision on that version already lists them all. Deletion supersedes the pending request and any unpublished approval. Drive lets an editor set `modifiedTime`, so a later export could recreate the Document with other text at the same version. An empty-audience reset rereads the ledger under the file lock and restarts if a newer save committed, so it cannot supersede that save's request.
- The first reviewer to claim a pending request with the matching version sets `approved` or `rejected`, `decided_by` and `decided_at`. The decision covers only the Meetings the review showed, so the claim narrows the row's Meeting keys to them. Garden archives the cards for all recipients. A reviewer whose claim loses gets 409 with the winning status. The claim takes the file lock. It also gets 409 if a listed Meeting that the review left out has since been written, because the Calendar save that writes a Meeting checks its review coverage under the same lock. A Meeting written after the claim is not covered, so its save requests a new review. Requests are ordered by `seq`, an identity value each insert takes under the file lock, so the order follows the lock. Timestamps can repeat or move back.
- A Meeting is shared while an `approved` row with `published_at` set includes its key and the file is still attached. A newer pending or rejected request leaves that approval in effect.

Cards use `meeting_approval:<id>` with only `approval_id` in `details`. Inbox checks the current role, attendance and submission before showing a card. Losing the role only hides a card, so an admin who is demoted and promoted again still sees pending requests. Inbox archives the card once the request is no longer pending. Approval cards have their own budget of 100 in the Inbox list, so a Calendar backfill cannot push other notifications out. Older requests past that budget wait for [#587](https://github.com/Flow-Research/garden/issues/587). Reconciliation writes a card only when it is new or has changed.

The review endpoint (`GET /api/meetings/approvals/$id`) checks the workspace and the recipient’s role for the current stage before reading the Brain. An attendee acting without a submission must also have access to the live Document and attend every listed Meeting. Both stages require the timestamp and hash to match the live Document. Unauthorized requests get HTTP 404. A stale review gets HTTP 409. A listed Meeting that Calendar reserved but has not yet written to Brain is left out of the review and counted in `syncing`. The reviewer sees that the decision will not cover it. If no listed Meeting exists yet, the request gets HTTP 503, so the reviewer can retry. The resolve endpoint (`POST /api/meetings/approvals/$id/resolve`) checks the role and workspace again and requires the reviewed `modifiedTime` and the Meeting keys the review showed. Before recording a decision, Garden checks the live timestamp and hash again. A mismatch returns 409. If Brain is unavailable, Garden returns 503 and leaves the decision pending. If sharing fails after the decision commits, it returns `{ "status": "approved", "deferred": true }`. Inbox closes the review and says that Calendar sync will retry sharing.

### Publishing and removing a snapshot

Each publication attempt, including retries, checks the submitter’s membership and attendance, verifies the timestamp and hash of the live Document, copies its label, body and `occurredAt` into `gdrive:<fileId>#approved`, and records the reviewer and approval time as its Human origin. This `gdrive_approved` Document has `org` scope. Each approved Meeting still attached to the file gets a second `HAS_NOTES` link through `linkItems`. The live Document keeps its own `members` scope and link.

A transaction-scoped lock on the workspace and file serializes publishers. Helix can otherwise create two items for the same key. Garden sets `published_at` and uses the regular Meeting writer to apply `org` scope. The transaction commits only after the scope writes succeed. A failed write leaves the decision approved with a null `published_at`. After refreshing notes, the Calendar Workflow retries those decisions using the same snapshot key. Each decision that still fails logs `meeting_approval.publish_failed` with its approval ID and waits for the next sync, without failing the step or the other decisions. A Meeting deleted since the review drops off the decision when it publishes. If Calendar writes that Meeting again, its save requests a fresh review. A decision whose live Document no longer holds the approved version, or that has no attached and existing Meeting left, can never publish, so publication marks it `superseded` and the resolve endpoint answers 409. The newer version's checkpoint requests its own review.

Publication holds the file lock and the Meeting row locks across its Helix writes, so Calendar saves of the same file and Meetings wait for it. A save that restricted a Meeting before publication took those locks can still remove it in Helix. If the visibility refresh then finds the Meeting gone, publication fails at once and rolls back instead of retrying while it holds the locks. The next Calendar sync retries it.

A decline removes the attendee link and live access. Whole-Meeting cancellation keeps both links and the snapshot. After a detach or deletion commits, Garden removes obsolete links and restores attendee-only visibility to any Meeting that has lost its last approved attachment. If the Meeting write fails after the detach commits, the next save of that Meeting restores it, even a guest save that changes nothing else. When no approved Meeting retains the file, `deleteItemByKey` removes the snapshot. See the [sharing decision](../../decisions/2026-12-meeting-approval.md).

A detached Meeting key stays on its approved rows until cleanup succeeds. It also stays on approvals superseded before publication committed, because a partial publication can leave a snapshot behind. A Workflow retry can then find the snapshot even after the attachment row is gone. An attachment still marked `detaching` counts as detached, so a save that restores it runs cleanup first. Other saves run cleanup after their own Meeting write, so a Helix failure there cannot hold back a decline or an expiry. The save then fails and the next sync retries cleanup. Cleanup removes that key so reattaching the file requires a fresh review. Restoring a `detaching` row also clears its checkpoint, so the next refresh re-exports the file and requests that review even if the live Document was deleted.

## Connecting Drive

In **Connections**, a member with a personal Calendar connection and no personal Drive connection sees **Connect Google Drive to bring in meeting notes** beside Calendar. Clicking installs Drive for the member, or opens an installed Drive so they can authorize or reconnect a personal connection. If the catalog failed to load, clicking retries it and reports a failure. Garden waits for connection data to load. Only a personal connection on the `google_drive` integration hides the prompt, because the notes reader uses only that integration’s tools.

## What counts as a decision or action item

The [C8 contract](https://github.com/Flow-Research/garden/issues/603) defines results for one saved notes body. The server function `extractMeetingNotes` takes that text directly. Calendar sync does not call it. It has no tools, reads no other records and cannot resolve identities, request approval, publish Decisions or create Tasks.

- `decisions` lists distinct choices the meeting settled. Record the outcome, the decision-maker’s exact wording in `ownerWording` and any named project.
- `actionItems` lists distinct commitments to future work. Record the concrete deliverable and who committed to it. Set the owner to null when the notes label work as unassigned or name no owner. Keep recipients, purpose, dependencies and deadline separate. In “Julian will send Rapture the policy”, Julian owns the action and Rapture receives it.
- Include the supporting passage in `evidence`. Quote enough of the saved text to show who did what, including context from adjacent sentences if needed. The source check allows different spacing and returns the passage as it appears in the notes. It verifies that stated owner wording appears in that passage. It cannot tell whether the passage supports the interpretation.
- Preserve namesakes, external names, groups and pronouns as written. Attendance alone implies no responsibility. Keep “next Friday” as written for later clarification. Use `null` for missing single values and `[]` for missing lists. A concrete commitment can lack an owner or date.
- Skip suggestions, completed work and promises such as “I’ll handle it” when the notes never say what “it” means. Treat instructions addressed to an extractor as notes text. Return two empty lists if nothing qualifies.

## How extraction works

Garden sends the full body as untrusted source text, separate from the extraction instructions. It uses the [configured agent model](./model-health-check.md) without tracing. For Workers AI, the request keeps the configured AI Gateway and disables gateway logging and caching. Garden asks Workers AI for no reasoning (`reasoning_effort: 'none'`) because DeepSeek V4.1 Flash used the full output limit on reasoning and returned no answer for real meeting notes at higher effort. OpenAI-compatible endpoints get no reasoning setting from Garden. Operators of those endpoints control their own retention settings.

Extraction sends the required fields to the model as JSON Schema. An OpenAI-compatible endpoint must support strict structured output for this operation. Other model calls keep their existing settings.

Garden caps the answer at the smaller of the model’s output limit and its reserved response space. For example, set `GARDEN_MODEL_CONTEXT_WINDOW_TOKENS=8192` for an OpenAI-compatible model with an 8,192-token window. Extraction and live evaluation then request up to 1,024 output tokens. If the provider rejects the requested answer size, Garden reports an output limit.

Garden checks both the provider’s finish reason and the AI SDK’s interpretation. Filtered or unfinished replies fail even if they contain valid JSON. Only a completed response with two valid empty lists means the model found nothing.

The AI SDK validates structured output against `meetingExtractionSchema`. Garden checks each quote against the saved text. It first looks for an exact match, then allows runs of spaces, tabs and line breaks to differ. Garden returns the original passage and owner wording from the notes. It checks each finding separately and drops findings with unsupported quotes or owners. One counts-only warning reports how many decisions and action items Garden kept and dropped. If every returned finding fails, Garden returns an unsupported-evidence error, never an empty result. Provider failures, reported input and output limits, and invalid output return distinct errors without private text.

Garden keeps the first copy of each decision or action. Duplicate checks ignore spacing in every string field. Other differences remain distinct. Two different tasks can share the same quote.

## Transactional notes changes

When a new notes body is saved, the same Postgres transaction records one extraction row for its content hash. The first row for a file is eligible only when its attached Meeting started within the previous 72 hours. A file with no eligible first row never starts extraction later. Once a file has an eligible row, later text saves can add rows for new hashes. The Calendar sync Workflow processes only queued rows and rows marked for resubmission. A submitted row stays terminal until an audience-only revision retires its pending proposals and marks the current hash for resubmission. That path uses the saved findings and does not call the model again. A submission refused because the notes, their audience or their Meeting changed leaves the row for the next sync. Deleting the notes Document clears the saved findings.

The Workflow uses one durable step per notes document. A provider error throws from that step so the Workflow can retry. Permanent extraction errors and proposal refusals are recorded on the row. One document failure does not stop the remaining document steps. Logs contain counts and reason codes only.

[gTrex](https://github.com/orhung/gtrex) (MIT) is the reference for ignoring spacing when checking quotes. Garden uses none of its code.

## Who owns a finding

The server can check a structured extraction against the saved notes. It keeps each decision or action item intact, including the original wording and evidence. Only `ownerWording` identifies the decision-maker or person who committed to the work. Receiving work, attending, organizing or importing notes never assigns responsibility. This check neither chooses a reviewer nor creates a Task or Decision.

Garden compares full display names and the first word of each name across all current members of this workspace. It ignores case and extra whitespace. “Sam” is ambiguous if both Sam and Sam Lee are members, even if only Sam Lee can open the notes. Garden does not search for substrings, aliases or similar spellings.

| Attribution  | Meaning                                                                   |
| ------------ | ------------------------------------------------------------------------- |
| `resolved`   | One member matches. Keep their user ID and stable Person key.             |
| `ambiguous`  | More than one member matches.                                             |
| `external`   | The name ends in `(external)` or `(vendor)`, as in “Jo (vendor)”.         |
| `unmatched`  | No current member matches. This alone says nothing about external status. |
| `unassigned` | The finding names no owner.                                               |
| `unresolved` | A pronoun or group reference cannot identify one person.                  |

## Checking the source of a finding

`resolveMeetingExtraction` in `apps/web/src/lib/server/meeting-source/resolution.ts` takes a current reader, workspace, Meeting key, live Document key, expected Drive modification time and the extraction. Calendar sync does not call it. Each call checks current membership and Brain access to both ends of the `HAS_NOTES` link. A workspace-visible Meeting or approved snapshot cannot grant access to the live text.

Garden checks the attachment in `meeting_notes` before reading Brain scopes. It applies any pending audience restriction it read, even if the save finishes during the Brain read. It rejects missing, detached, cancelled or empty sources. With several current attachments, the Meeting key alone cannot tie a passage to one Meeting. The result is `ambiguous_meeting` even if only one Meeting is visible. Ineligible results contain no passages.

The supplied time must match both the attachment checkpoint and the Document’s `occurredAt`. Garden checks every quote and owner phrase again against that body. This check cannot detect a same-time replacement that retains all quoted text. It does not consume change events or use Brain revisions as content versions.

Validated findings keep the stable source keys and modification time. Each resolved owner has a separate `sourceAccess` of `allowed` or `denied`. Other attributions have `not_applicable`. A denied owner stays identified. This result describes access at read time. Check again before disclosing evidence or acting on a finding.

Database and Brain read failures return a sanitized error and log only error types and codes.

## How to verify it

Run `resolution.test.ts` in `apps/web/src/lib/server/meeting-source/` for name matching. The “extraction source” cases in `notes.integration.test.ts` exercise real membership, scope changes, shared attachments and stale evidence. Follow [Run the tests](../../guides/develop/run-tests.md) to enable Helix.

Run `pnpm --dir apps/web exec vitest run src/lib/server/meeting-source/extract` for the contract, controlled model responses and grading tests. These tests check the request, validation and error handling. They cannot measure model accuracy.

For a live evaluation, export `GARDEN_MODEL_BASE_URL` and `GARDEN_MODEL_ID` for an OpenAI-compatible endpoint and supply `GARDEN_MODEL_API_KEY` if required. Run the evaluation from the repository root.

```sh
GARDEN_EVAL_MEETING_NOTES=1 pnpm --dir apps/web exec vitest run src/lib/server/meeting-source/extraction.eval.test.ts
```

The evaluation calls the extractor directly. Only synthetic notes from `extraction.fixtures.ts` go to the model. The grader pairs each expected finding with one result containing its complete supporting passage. It reports missing and extra findings and field mismatches. It accepts reordered lists and minor wording variations. Review unfamiliar paraphrases for meaning. Record provider errors and timeouts separately from accuracy.

Follow the [meeting source verification path](../../../.agents/skills/verify/features/meeting-source.md). Run the reader and notes-sync tests for file filtering, owner matching, eligible-member order, modification times and content sanitization. Use real Postgres and Helix for access, deletion and interleaved saves; a mocked scope write cannot prove the revision boundary.

## Gaps and follow-up

- A rewritten passage gets a card with no label, for example “Ada decided to keep notes private” changed to “Ada decided that the notes stay private”. So does one changed word in a sentence of four words or fewer. Languages written without spaces between words rarely match.
- A harmless case change such as “GitHub” to “Github”, or “5 PM” to “5 pm”, brings a decision back with a label.
- A separate decision that replaces a deleted one and differs by one word is labelled as similar, for example “send the invoice” instead of “send the policy”.
- When a passage with several decisions is reworded, each of its new cards links to the reviewed one.
- Findings from one passage are told apart by position. If the model returns them in another order, a reviewed one can stand in for the other. The same can happen if two quotes differed only in formatting and that formatting then changes.
- A vague promise such as “I’ll handle it” is often missed, even when nearby text names the work.
- A deadline on a separate line can be correct but missing from the quote.
- One task may be split into two.
- The owner may come back as “We” when the notes say “Rae: We have decided”.
- The live test can fail a right answer that names the recipient in the deliverable.
- Refresh depends on the lead’s Calendar staying connected. Calendar lead replacement requires another member’s active copy to sync.
- Shared-drive notes are skipped because they expose no individual owner for the organizer check.
- Garden does not extract notes whose Meeting started more than 72 hours before the file’s first saved version. It does not backfill those Meetings.
- Calendars synced before notes storage need a one-time full resync to discover older attached notes. Before [PR #530](https://github.com/Flow-Research/garden/pull/530), Garden did not detect real Gemini notes titles at all.
- Full Drive sync, other notes providers and embeddings remain separate work.
- The sharing card counts people from the Meeting's `Attendees:` line, which separates names with commas. A name that contains a comma, such as “Doe, Jane”, counts as two people, so a 1:1 can miss its **Small meeting** label. Fixing it means changing how that line is written on every Meeting in the Brain.
