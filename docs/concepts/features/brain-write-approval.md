---
title: Human approval for Brain write-back
description: How Garden reviews, edits, and publishes decisions proposed by agent runs.
status: current
owner: '@KolarDev'
last_reviewed: 2026-12-26
---

## What the feature does

After an agent run, Garden can propose durable knowledge for the Brain. Decisions use an explicit Decision proposal type and always wait for an assigned human reviewer. The reviewer can edit the decision and its links, then approve or reject the complete version from the Inbox.

## Why it works this way

Confidence may allow recognized non-decision knowledge to bypass review, but it must never publish a decision automatically. Decisions affect shared understanding and therefore require a person to approve them. Unknown proposal kinds also go to review because Garden cannot safely apply an unrecognized write policy.

Approval records the version the reviewer saw. The approved version is saved in Postgres with a publish job in the same transaction. A background publisher then writes the Brain decision and its links idempotently. This keeps approval recoverable when Brain or Helix is unavailable and prevents a retry from asking for approval again.

## Scope

In scope:

- Require review for every Decision proposal and every unknown proposal kind.
- Keep recognized non-decision write-back behavior unchanged.
- Require a source Meeting and supporting passage for meeting-derived decisions.
- Carry optional `DECIDED_BY` and `ABOUT` links with the proposal.
- Route the proposal only to an eligible assigned reviewer.
- Allow the reviewer to edit the decision text and links before approval.
- Track the source notes Document key and Brain revision with each proposal.
- Recheck source Document access, audience, and revision at approval and publication.
- Supersede stale pending proposals and stop unpublished jobs when the source revision changes.
- Publish a Brain item with type `decision` and links through `linkItems`.
- Record the approver and approval time on the proposal and Brain item.
- Retry the same approved version without another approval.
- Keep the decision no wider than its source.
- Keep reviewer assignment and approval attribution reusable by C8.

Out of scope:

- A new approval screen outside the existing Inbox.
- Editing an approved decision through the proposal flow.
- Automatic inference of missing project or decision-maker links.
- Changing the existing behavior of recognized non-decision kinds.
- C8 meeting extraction and Task-specific proposal fields or publication.

## What the user sees

1. An eligible reviewer sees a decision card under **Decisions to check** in the Inbox's **Needs you** tab, with its publish state: `Waiting`, `Saving`, or `Couldn't save`. Decision text and Meeting titles are not stored in the card. When the list loads, `GET /api/brain/proposals/summaries` reads the decision text and its Meeting title with the review screen's own checks: the same reviewer filter (`reviewableDecisionProposals`) and the same source read (`readProposalSource`). The row then shows the decision first and "From <meeting>" below it. A decision that fails either check, or a failed read, keeps the plain title "Review a decision from a meeting". Supporting passages and link labels are never returned to the list.
2. Opening the card loads its private review from `GET /api/brain/proposals/$id`. Garden checks workspace membership, reviewer assignment, source access, and the live notes revision before it returns decision text, Meeting details, supporting passage, and link labels. A stale or unavailable source returns no review content. If the decision resembles one reviewed before the notes were edited, the open card says whether that one was declined, approved without a confirmed save, or approved and saved. The line is hidden if the reviewer cannot read the earlier meeting, while the decision is saving, or after a failed publish. It does not show the earlier text or reviewer, and the Inbox list carries no label.
3. The reviewer approves or rejects the complete edited version. Only the assigned reviewer can take either action, and each action carries the `review_version` shown by the detail read.
4. After approval, the review shows an `Approved` badge with the reviewer’s name and local approval time. When the reviewer has no display name, it reads “Approved by you” and still shows the time. These details stay visible during retries. The card shows `Saving` while Garden publishes the Brain item and links.
5. If a linked person or project was deleted, Garden archives the old card and creates a draft for the same reviewer. It clears only deleted links. The original text, links, reviewer and approval time stay in the history. The draft needs fresh approval before it can publish.
6. A failed publish shows `Couldn't save` and offers retry for the same approved version. Active Decision cards cannot be archived by a single-item or bulk archive, and a refresh restores one archived by an older client. Successful publication archives the card. If the source revision changes first, the superseded decision leaves the Inbox.
7. If no eligible reviewer exists, the proposal remains unpublished and does not become an actionable Inbox item.
8. A published Decision is found by its meeting as well as by its own words. When `brain_search` returns a Meeting, or a notes Document linked to one by `HAS_NOTES`, the result adds `linkedDecisions`: the Decisions linked to that Meeting by `DECIDED_IN`, each with the Meeting's current title and date. Every item on the way, including the Meeting, passes the reader's access check, and a hidden Meeting is not followed. The direct hits are unchanged. Linked Decisions come in a separate list, capped at 8 and taken from the top 4 Meetings or notes, and a failed lookup is logged and leaves the hits as they were. The lookup lives in `packages/agent-runtime/src/agent-tools/linked-decisions.ts`.

## Where it lives

The agent proposal tool and write-back policy live in `packages/agent-runtime/src/brain-write-back.ts` and `packages/brain/src/services/write-back.ts`. Proposal persistence lives in `packages/db/src/schema/brain-telemetry.ts`. The review API and Inbox card live under `apps/web/src/routes/api/brain/proposals/` and `apps/web/src/features/inbox/`. Brain publication uses the existing leased outbox and drain pattern from [Brain sync](./brain-sync.md), with a dedicated job contract for approved proposals.

The saved item uses the Brain item model and the core relationships documented in [Brain item types](./brain-item-types.md).

## Data and permissions

Before storing a proposal, Garden checks each supplied person and project against the run’s Brain read permissions, workspace and expected item type. An unavailable or mismatched target blocks submission. Decision proposals store the source Meeting, source notes Document key and revision, supporting passage, edited decision text, optional decision-maker and project targets, assigned reviewer, approved version, and publication state. The approval record stores the approver and approval time.

Issue runs can use the workspace-approved notes snapshot (`gdrive:<fileId>#approved`) linked to a shared Meeting. They cannot read attendee-only notes. Runs with access to live notes can still use the live Document. Both sources share the Drive file lock. A private edit leaves the snapshot reviewable. Replacing the snapshot retires proposals for its previous revision. Removing a Meeting link retires proposals from that Meeting.

The run owner is the default reviewer for run write-back. A trusted meeting extractor calls `submitMeetingProposal` in `packages/agent-runtime/src/meeting-proposal.ts` with the database, Brain service, workspace, confidence, validated proposal and an extraction producer. The producer supplies an extraction ID, a stable proposal key for one finding and an explicit reviewer user ID or `null`. The model has no reviewer field. The extraction ID identifies the producing batch without requiring a run owner. Calendar notes extraction calls it after `syncNotes` from `apps/web/src/calendar-sync-workflow.ts`. It assigns each decision to its readable matched owner, then the readable member organizer, then the readable lead Calendar member. Decisions use confidence `1`; the decision proposal policy still requires review. Extraction identity stays stable across notes revisions so an approved or rejected finding cannot return after an audience change or small edit.

After a reviewer approves a meeting decision, the request starts the existing Brain publish drain through `waitUntil`. The scheduled drain remains the durable retry path. Rejection does not start publication.

Submission locks the notes file, checks the current attachment, revision, passage and links, and verifies the assigned reviewer's workspace membership and access. Automatic extraction uses live notes only. An explicit null stores an unassigned proposal outside Inbox. Repeating the same finding key for the same Meeting, Document and revision preserves the original review and assignment. C8 owns matching findings across revisions and resolving owners. For a finding [similar to a reviewed one](./meeting-notes.md#when-a-reviewed-passage-is-edited), the extraction producer also supplies the earlier proposal ID, stored in `similar_to_proposal_id`. Model output and agent tool arguments cannot set it. The detail read returns only `similarOutcome` after its access checks: `rejected`, `published` when the earlier decision was saved in Brain, or `approved` when no save is confirmed. That covers an approval a notes edit superseded first, and a save whose response was lost.

Migration 0086 assigns legacy pending knowledge proposals that predate `assigned_reviewer_id`. A user-scoped proposal goes to that user when they are still a workspace member. An org or team proposal goes to the workspace's earliest owner, then admin, then member. Rows without a safe recipient stay unassigned and are not actionable. Migration 0087 marks pending knowledge rows whose kind is `decision` as superseded. These older proposals lack verified meeting evidence. Garden retains the original rows for audit and requires a new proposal with a source Meeting, notes revision and supporting passage. Already resolved proposals and explicitly typed decisions are unchanged.

Helix writes the notes before Postgres records the checkpoint. In the checkpoint transaction, Garden supersedes pending reviews and unpublished approvals whose source revision is missing or differs from the live revision. It clears outstanding leases and stops new writes. An attempted job can still check whether Brain saved the decision before the notes changed. A change to the audience alone can replace the Brain revision and triggers the same checks without requesting a new review of the Drive content. Detaching a file retires outstanding proposals for the departing Meeting, including proposals that cite its approved snapshot. Reviews for another Meeting on the current revision survive. Deleting the live notes retires all outstanding proposals for that live Document. Published decisions keep their approval record.

Garden checks the source Meeting and notes Document access and revision again before approval and publication. The resulting Brain scope is the intersection of the Meeting and notes Document audiences.

The proposal and publish job are committed in one Postgres transaction. Brain writes occur through the publisher and use a stable operation identity so retries create one decision and one set of links. The publisher locks the notes file before the job row, checks workspace membership and reads the live source. Review and publication also check Calendar’s committed attachments and pending audience restrictions. A snapshot must still have a published approval covering the source Meeting. It links a hidden Decision without claim text. A single Helix write checks the source revisions, the notes attachment and all approved links before adding the text, embedding, current audience and original approval time. A personal decision stays personal. Failed attempts can reuse the hidden item without deleting a completed decision.

The Inbox API uses `pendingReviewWhere` to scope edits and `resolveMeetingReview` to approve, reject or retry. Each action verifies the assigned reviewer, source access and displayed version. Approval also validates the destination. Rejection requires no destination access and creates no job. A retry reuses the existing approval and job.

The worker dispatches by the stored proposal type through `publishers` in `apps/web/src/lib/server/brain-publish/publishers.ts`. Each registered destination validates its permissions and writes the approved version using the supplied transaction and stable operation key. Only the Decision publisher writes Brain items and relationships. The registry requires a handler for every meeting proposal type. Ordinary knowledge retains its own write policy.

After an uncertain final write and before retrying, Garden looks up the decision by proposal ID. An indexed claim with the same text, approver and approval time confirms success. A hidden item cannot confirm success. If Brain is unavailable the check runs again, even after the source changes. A superseded proposal can only confirm a previous save.

The publisher saves the job result, clears its lease and updates the proposal in one Postgres transaction. A temporary service failure, including an interrupted Helix response body, schedules another attempt in five minutes. After a failed link check or write, the publisher checks whether the linked items still exist in the workspace. Only confirmed deletion creates a corrected draft. A loss of access keeps the original links. A malformed response, changed source, revoked access or invalid link stops automatic retries once the outcome is known. The reviewer can retry an available failed decision immediately unless another publisher already holds its lease.

## How to verify it

The user path is documented in the [C11 verification map](../../../.agents/skills/verify/features/brain-write-approval.md).

Proof must cover high-confidence decisions, unknown kinds, reviewer assignment, editing, authorization, source visibility, approval transaction and job creation, idempotent publication, failure after item creation, retry without re-approval, complete relationship writes, and Inbox saving/error/archive states.

## Verification follow-up

- Run the local Postgres migration for the publish-job table before exercising
  approval and publication.
- Check that a link failure leaves the claim out of search and that a retry
  publishes the same item with the original approval time.
- C8 adds Task storage and validation, its Inbox fields and a Task publisher to the registry. The shared job, version checks, lease and retry handling apply to each registered destination.
