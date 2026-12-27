---
title: Meeting notes follow the Meeting audience
description: Decision record for saving attached Gemini notes as Brain Documents scoped to the Meeting audience, intersecting audiences for shared files, and fencing access with Document revisions.
status: decision
owner: '@devrapture'
last_reviewed: 2026-12-10
---

**Date:** 2026-12-10. **Outcome:** accepted in [PR #535](https://github.com/Flow-Research/garden/pull/535), part of [#512](https://github.com/Flow-Research/garden/issues/512). The behavior is described in [Google Drive meeting notes](../concepts/features/meeting-notes.md).

## Context

Garden already saves Calendar Meetings with an attendee-only scope. Gemini attaches its notes to the event as a Google Doc owned by the organizer. Garden reads that Doc with a member's personal Drive connection and saves it in the Brain, which authorizes every read against the stored item scope. Helix has no transaction across items, so the Meeting and its notes Document cannot change access in one write.

## Decision

- **Organizer trust boundary.** Only attachments on the confirmed lead copy count, and the Drive file must be an untrashed Google Doc with a Gemini notes title whose visible owner is the event organizer. Garden treats the organizer's attachment like the invite list: the notes Document gets the Meeting's audience. It does not mirror Drive permissions, so an invited member can read notes that Drive would not open for them.
- **Shared files intersect audiences.** One Document exists per Drive file. When several Meetings attach the file, only members in every audience can read it. With no common member, Garden deletes the Document.
- **Postgres ledger.** `meeting_notes` records each Meeting's attachment, its lead copy and the last saved Drive modification time. It holds no notes text, titles or emails. A lead write reserves its attachments in a guarded transaction before any Brain write, so a concurrent reconciliation sees the new Meeting and fails closed. The same transaction marks a dropped attachment, or every attachment of a Meeting that is gone, as `detaching`. Reconciliation ignores those rows, and the writer deletes them after reconciling.
- **Revision fencing.** Reconciliation reads the Document revision before the ledger and Meetings, writes with `ifRevision`, and rereads all three before it records success. Any change restarts the attempt from fresh reads. A restriction forces a new Document revision even when the scope already matches. The Document's `occurredAt` records the Drive version of its body, so an older export from another lead cannot replace a newer body.
- **Narrow first, then converge by retry.** Before a Meeting write that removes members, deletes the Meeting, or attaches a file another Meeting already uses, the save records its new audience as the Meeting's pending audience in `calendar_meeting`, then narrows notes to members who already read them and stay in every audience. Every notes save intersects with a pending audience until it is cleared, so a concurrent refresh that read the old Meeting cannot widen notes again. Another save of the same Meeting never widens or clears a pending audience before its own Meeting write lands, because the save that set it may still be in flight. Everything else is reconciled after the Meeting write on every attempt. A failure between the two leaves the Workflow step to retry, and the retry repairs notes access from current state.
- **Size limit.** Writes larger than Helix's 16 MiB request bound are rejected without truncation. A refresh keeps the last saved version, and an oversized first export leaves no empty placeholder. A widening rewrite keeps the Document for members who could already read it.

## Trade-offs

- Mirroring Drive permissions was not chosen. It would need a readable Drive connection for every audience member and a Drive check per member on each refresh. Members without Drive connected could never read notes.
- Granting access is eventually consistent. A member added to a Meeting reads its notes only after the reconciliation that follows the Meeting write succeeds.
- Narrowing that leaves no current reader deletes the Document, which the next refresh exports again for the new audience.
- Owner matching does not prove the file belongs to this event. An organizer who attaches notes from another Meeting shares them with this Meeting's audience.
- Shared-drive notes are skipped because Drive reports no individual owner for them.
