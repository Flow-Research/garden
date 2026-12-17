---
title: Keep live meeting notes private when sharing a snapshot
description: Why Calendar sync stores attendance separately from visibility and why sharing requires a decision for each Drive version.
status: decision
owner: '@devrapture'
last_reviewed: 2026-12-17
---

## Context

[Meeting notes](../concepts/features/meeting-notes.md) can change after a workspace owner or admin shares them. A shared Meeting must still tell Calendar sync whose Drive connections it can use and who can read later edits. With one file attached to multiple Meetings, live access depends on all of their attendee lists.

## Decision

For [#512](https://github.com/Flow-Research/garden/issues/512), Calendar sync owns a Meeting’s attendee list. One writer derives the Meeting’s scope from that list and its published approvals. Sharing changes visibility while preserving the attendees.

Reading a review discloses the full notes, even when the reviewer rejects sharing. Each attachment therefore identifies the organizer from Calendar. The member who syncs a guest copy cannot act for that organizer. Each version records the required workspace membership IDs, the IDs that consented and the time the last organizer agreed. A single organizer ID would let one organizer disclose a file used by another Meeting. Membership IDs also prevent a member who leaves and rejoins from restoring an old request.

The review covers a saved Drive version and its attached Meetings. Drive can reuse a modification time when a deleted Document is recreated. Each review therefore binds that time to a SHA-256 hash of the saved label and body. A Brain revision would also change when attendance alone changes access. The notes writer delivers changes to handlers in its final ledger transaction. This keeps the approval request and the notes checkpoint together without storing the content in Postgres. A conditional decision records who approved or rejected the version and when.

The approved Document needs its own key because Brain writes match canonical values within a workspace and storage label. It also needs its own canonical type because live notes reconciliation follows the Meeting’s `HAS_NOTES` links to find Drive files. Each Meeting keeps its link to the live Document and gains a link to the snapshot.

## Consequences

The workspace can keep reading a reviewed version while attendees see edits. The Calendar Workflow can retry an unpublished decision as long as the live version still matches. If the text has changed, the decision is superseded and the newer version needs review.

Organizers can request sharing only from the [live notes audience](./2026-12-meeting-notes-access.md). Until all organizers agree, even an owner or admin cannot use Inbox to read a private one-on-one they did not attend. An outside or unknown organizer prevents sharing. Once organizers agree, an owner or admin still has to approve publication.
