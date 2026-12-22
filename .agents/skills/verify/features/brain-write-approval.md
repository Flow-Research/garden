# C11 human approval for Brain write-back

## Setup

Use the local Garden stack with local Postgres and Brain services. Create one workspace with a run owner, a second workspace member, a Meeting with notes, and Brain items for a project and any known decision-maker. Keep the Meeting scope narrower than the workspace when testing visibility.

## User path

1. Run an agent write-back that proposes a high-confidence Decision from the Meeting. Confirm it creates a pending proposal rather than writing directly to the Brain. Confirm the Meeting, linked notes Document key and revision, and supporting passage are present, while project and decision-maker links may be blank.
   Repeat with a wrong-type, inaccessible or foreign workspace link. Confirm no proposal is stored. Reject a proposal with an incorrect Meeting and re-propose with the correct Meeting and passage.
2. Confirm the eligible run owner receives the Inbox card and another member cannot approve or reject it. Remove the owner's source access and confirm the proposal is unpublished and not actionable.
3. Restore access. Edit the decision text in the existing Inbox card. Search for people and projects by partial name, select and clear either link, then save. Confirm the card shows the chosen names. Verify that a wrong-type, private or foreign workspace target fails without changing the review version.
4. Approve as the assigned reviewer. Confirm Postgres commits the approved version and one publish job together. Confirm the card shows `Approved`, the reviewer’s name, the local approval time and `Saving`, and is not archived yet. Repeat with a blank reviewer name and check that “Approved by you” and the time stay visible during saving and retry. Try the single-item archive route and the bulk archive actions while the card is pending or saving; confirm the card remains visible and a stored `archived = true` row is restored on reconcile.
5. Drain the local publish job. Confirm the Brain contains one item with type `decision`, human approver attribution, and the expected `DECIDED_IN`, `DECIDED_BY`, and `ABOUT` links. Confirm its visibility is no wider than the intersection of the Meeting and notes Document audiences.
6. Approve a second decision. Interrupt a link write before all links succeed. Check that search and the Meeting neighborhood omit the decision. Confirm the Inbox card shows `Couldn't save` and offers `Retry` without Edit or Reject. Restore the service and choose **Retry**. Confirm the card shows `Saving` until the same item has all its links, then disappears. Check the original approver and approval time remain unchanged on the failed and retrying cards and match the published Brain origin.
7. Reject another pending proposal. Confirm no Brain decision or publish job is created and the Inbox card is archived.
8. Propose an unknown kind and confirm it goes to review. Propose a recognized non-decision kind and confirm its current direct-write or review behavior remains unchanged.
9. Change or detach the source notes after proposal creation and confirm the pending proposal is superseded in Postgres and removed from actionable Inbox items. Repeat with an audience-only rewrite and a queued approval. Confirm stale reviews leave the Inbox, the queued job loses its lease and cannot be retried, and published decisions remain intact. Confirm a proposal for the live revision survives a delayed checkpoint. An unassigned proposal must reject approval by a workspace member.
10. Save meeting notes longer than 4,000 characters and run a write-back that needs a passage past the first page. Confirm `brain_neighborhood` returns `bodyLength` and `nextBodyOffset`, and that a second call with `bodyOffset` returns the later passage needed for the proposal.
11. From an issue run, propose against attendee-only notes, then against the shared Meeting's approved snapshot. Only the snapshot should reach Inbox. Edit the private notes and confirm the snapshot proposal stays reviewable. Publish the replacement snapshot and check that only outstanding proposals for the previous snapshot are retired.
12. Seed a pending decision before migration 0082, then upgrade through 0086. Confirm the original claim remains superseded, cannot publish as knowledge, and can be proposed again with fresh meeting evidence.

13. Submit a live meeting finding with no run owner. Check membership, evidence and notes access, including a non-reader and an explicit null reviewer. Replay with the same finding key and different wording. Confirm one pending row and no reassignment or publication.

14. Route a second test-only destination through the registry. Confirm stale versions, changed evidence and denied destination permissions prevent its write. Confirm the valid handler receives the approval and operation key without invoking Decision publication.

Record `PASS`, `FAIL`, or `INCONCLUSIVE` for each path. A mocked Brain cannot prove the no-partial-search guarantee; use the local Brain integration path for that case. If the test runner cannot spawn workers, record that environment limitation separately rather than treating it as a product pass.
