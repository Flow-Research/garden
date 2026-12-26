# Google Calendar meeting source

## Setup

Use the local offline stack with Postgres, Helix, and chat model and embedding support. Configure `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` for the local OAuth callback, and enable the Google Calendar API in that Google project. Use three test members in one workspace with separate browser sessions. Give each access to a chat agent with permission to read the Brain. Use Calendar addresses that match the Garden emails of the two invited members, Ada and Tunde. Use a fourth Google account outside the workspace as the organizer.

## User path

1. Create an event with a unique title on the organizer's primary calendar. Set its start for today so it falls within the initial 90-day sync window. Invite Ada and Tunde and leave guest-list visibility enabled. Connect **Google Calendar** as Ada in **Connections**. Leave Tunde's Calendar disconnected.
2. Wait for Ada's initial Calendar sync. In local Postgres, confirm her `calendar_sync_state` row has `status = 'idle'` and a `last_synced_at` from this run. Ask each member's chat agent to call `brain_search` with the event title. Ada and Tunde should find the same Meeting ID, with both Garden names. The third member should get zero matching Meetings. Check that the stored Meeting has exactly Ada and Tunde in both `attendeeUserIds` and its `members` scope and an outgoing `ATTENDED_BY` link to each Person.
3. Move the event on the organizer's calendar. Invoke the local five-minute schedule and wait for Ada's next sync. Check that the same Meeting now has the new start time.
4. Decline from Tunde's Google Calendar while his Garden connection is still disconnected. Invoke the schedule again and wait for Ada's sync. Repeat the searches. Ada should find the same Meeting. Tunde and the third member should find no matching Meeting. Check that only Ada remains in the attendee list and scope and only her Person has an `ATTENDED_BY` link.
5. Save the action, expected and observed results, and sanitized evidence under the path in [Verify Garden](../SKILL.md).

Repeat steps 1–4 using a workspace member as the organizer with their Calendar disconnected. The organizer also appears in the audience and has an `ATTENDED_BY` link, including after Tunde declines. Keep the third member off the invite and confirm they still get no result.

Cloudflare local development runs Cron Triggers on demand. Invoke the configured schedule on the local Vite port. [Test Cron Triggers locally](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

```sh
curl -fsS 'http://localhost:3000/cdn-cgi/handler/scheduled?cron=%2A%2F5%20%2A%20%2A%20%2A%20%2A&format=json'
```

Without `time`, the delivery uses the current time. A top-of-hour delivery retries failed calendars. Replaying a delivery reuses its Workflow ID.

For catch-up, use a disposable local calendar with no other scheduler or manual deliveries. Wait for all queued and active runs to finish. Confirm `status = 'idle'` and `notes_run_id IS NULL`. Keep the connection unchanged throughout the test.

1. Capture an unused delivery time with `T=$(node -p 'Date.now()')` after the last connection. Set `full_notes_through` to `to_timestamp(T / 1000.0)` and `week_notes_through` to two hours earlier, substituting the numeric value of `T` in SQL. Use that same millisecond timestamp below. It covers the latest daily slot and precedes the next one, even if the wall clock crosses a slot during setup.
2. Run the command and wait for notes to finish. Only `week_notes_through` should advance to `T`.

   ```sh
   curl -fsS "http://localhost:3000/cdn-cgi/handler/scheduled?cron=%2A%2F5%20%2A%20%2A%20%2A%20%2A&time=$T&format=json"
   ```

3. Set `full_notes_through` to two days before `T`. Capture a new, later `T` and repeat the command. Both checkpoints should advance to the new time. Reconnecting also requests a full scan.

Run access expiry separately. Verify that it starts no syncs and that the five-minute handler never runs expiry.

```sh
curl -fsS 'http://localhost:3000/cdn-cgi/handler/scheduled?cron=0%20%2A%20%2A%20%2A%20%2A&format=json'
```

Report `PASS`, `FAIL`, or `INCONCLUSIVE` for the scenario. A missing OAuth connection, missing search tool invocation, or unavailable database or model prevents a complete user-flow check.

## Gemini notes user path

Use the same organizer and invitees with Google Drive API enabled. Connect personal Calendar for the member whose copy becomes lead. Start with that member’s Drive disconnected. Use real Gemini notes when available. A test Google Doc must be owned by the event organizer, named `Test - Notes by Gemini`, and attached to the organizer’s event. Put a unique search phrase, two lines, and a test email address in the Doc. Never include notes text, titles, emails, tokens or credentials in logs or committed evidence.

1. In **Connections**, confirm the connected personal Calendar card shows exactly **Connect Google Drive to bring in meeting notes**. Reload and confirm no prompt appears while connection data is loading. Click the prompt and complete the existing personal Drive flow. Confirm it disappears. A Workspace Drive connection alone must not hide it. Repeat with a native `google-drive` connection if available.
2. Sync Calendar. For notes on a Meeting that has not started yet, or that started more than four hours ago, use the seven-day check above or reconnect. For a Meeting that started more than seven days ago, reconnect Google Calendar before each notes sync below. Confirm its row becomes `idle` with a new token before notes work starts. Check that `meeting_notes` holds the workspace, Meeting key, file ID, lead copy identity and modification time, with no notes text or emails. Confirm the Brain has one Note storage Document keyed `gdrive:<fileId>` and one `HAS_NOTES` link from the Meeting. Its scope must equal the Meeting’s audience; label and body contain no email, and the body retains the two lines.
3. Search as Ada, Tunde and the uninvited member. Only Ada and Tunde may read the notes. Rerun sync without changing the Doc and confirm no duplicate Document or export. Edit the Doc without changing the event and sync again. The same Document must receive the edit and a new modification time.
4. Make the lead’s Drive unable to read the Doc but leave an invited current member’s personal Drive able to read it. Edit the Doc, since an unchanged modification time skips export, then sync and confirm that member becomes the content origin actor. Remove all eligible Drive access and sync again. The prior version must remain. A readable connection belonging only to the uninvited member must never be tried.
5. Decline as Tunde, then sync Ada’s active lead copy. Tunde must lose both Meeting and notes access. Reinvite and sync; access returns. Remove Tunde from the invite and sync; access goes again. Repeat cancellation of just Tunde’s copy and incomplete-list access expiry. Cancelling the entire Meeting must retain its notes, link and row.
6. Remove the attachment from an active lead copy and sync. Confirm `HAS_NOTES` is removed, the unused source Document is deleted, and the tracking row is removed. Attach one organizer-owned file to two Meetings with partly overlapping audiences. Only their common members may read it. With no common member the Document is deleted. Removing one attachment must not delete a Document still used by the other Meeting.
7. Attach a Gemini-titled Doc owned by somebody other than the organizer, then one from a shared drive. Neither may be exported. Other attached Docs, prefix-only Gemini titles and missing file IDs must be ignored. A non-lead guest’s private attachment must not create a row. Sync a new confirmed lead and check that stored lead columns change.
8. Force one notes read to fail temporarily while another Doc succeeds. Calendar must remain idle with its new token, and the other Doc must still refresh. While the notes Workflow is waiting to retry, remove a guest and run the next event sync. Confirm that the Calendar token advances, the guest loses access and the original `notes_run_id` remains the only notes owner. Reconnect during that retry and confirm that the next available refresh checks older notes. A Doc exceeding the complete serialized Helix request limit must preserve its last version and modification time, with no truncation.

Run the real Postgres and Helix integration suite for interleavings that are not reproducible through normal clicks: removal during fetch, placeholder creation and immediately before text save; failure after a Meeting write but before notes access reconciliation, where the removed member must already have lost notes access, including when a notes refresh saves between narrowing and a Meeting write that fails; a guest save of the unchanged Meeting while the organizer's narrowing is in flight, which must keep the pending audience; a new Meeting attaching a shared file, where members of only the other Meeting must lose access before it publishes, including on a retry after the attach failed before narrowing; a deleted Meeting sharing a file with another Meeting; an older export saved after a newer one; deletion and retry; and a narrow source delete refusing uploaded files. Inspect the Document revision before the Meeting read in those tests. A mocked Brain cannot prove these access races.

Before testing calendars synced before this feature, perform one full Calendar resync to discover attachments on older Meetings. Before PR #530, no real Gemini notes were detected by the attachment title rule.

Record `PASS`, `FAIL` or `INCONCLUSIVE` for sync, edit and guest-decline proof, and name any untested path. When `GOOGLE_CLIENT_ID` or `GOOGLE_CLIENT_SECRET` is empty, report real-account verification as `INCONCLUSIVE`; do not print either value.

## Workspace sharing

Check that an eligible attendee can submit the externally organized event above. Then have Ada organize a fresh event with Tunde and attach a Doc she owns. Keep Ada, Tunde and the uninvited member in the member role. Add an owner and an admin to the workspace in separate browser sessions. Invite neither reviewer. Use synthetic content and keep Meeting titles, notes and email addresses out of evidence.

1. Sync the Doc. Confirm Ada and Tunde get cards and the row is `pending` with no submitter. As the uninvited member, the owner and the admin, try to open the review and post a decision by ID. Expect 404. Choose **Keep private** as Ada and sync again. Confirm the version stays `kept_private`. Edit and sync. As Tunde choose **Request workspace sharing**. Confirm `requested_at` is set, the row is `pending` and each reviewer gets **Meeting notes ready to share**. Inspect the persisted cards for a generic title and only `approval_id` in `details`. Check that no Meeting title or notes text reached Postgres.
2. Open the card as each reviewer. Verify each Meeting title and time, the Drive document title, the notes and the sharing audience. Brain search as either reviewer or the uninvited member must still hide the Meeting and live Document. As a member, request the review and submit a decision directly. Both requests must return 404.
3. Keep the review open. Edit the Doc and sync. Confirm the old request is `superseded`. Attempt to approve the stale version and expect 409. Request sharing as Ada. Reload Inbox, reject the new version and check that both cards disappear. Reload the resolved review as an admin and expect 409. Sync again and confirm there is no new request or snapshot.
4. Edit, sync, request sharing as Ada and approve as the owner. Confirm the Meeting has `org` scope and still lists both attendees. Follow both `HAS_NOTES` links. The live Document stays private. The `gdrive_approved` snapshot at `gdrive:<fileId>#approved` has `org` scope, the reviewed label, body and Drive time, and the owner’s ID and decision time in its origin. Check that `published_at` is set.
5. Edit the notes again. Refresh the notes. Confirm both attendees get the new request, the non-attendee reviewers cannot open the new version, and the uninvited member sees only the Meeting and the last approved snapshot. Change the Meeting time and sync. The Meeting stays shared and the time changes without creating a new request.
6. Have Tunde decline. Check that he loses his attendee link and live notes access but retains access to the Meeting and snapshot. On separate events, verify that whole-Meeting cancellation keeps sharing, detaching the last approved file restores attendee-only visibility, and deleting the last approved Meeting removes the snapshot.
7. Attach one file to two Meetings. Check that the review lists both, request sharing, then approve and confirm both link to one snapshot. Attach the same file to a third Meeting and verify it stays private pending a new decision. Remove one approved attachment and confirm the other approved Meeting keeps its link.
8. Review a request that lists a Meeting Calendar has not written yet. The review lists only the written Meetings and says one is still syncing. Request sharing and approve. Confirm only the listed Meetings are shared. Sync the missing Meeting and confirm it gets its own request.

Test a file attached to two Meetings with partly overlapping audiences. A member of only one Meeting cannot submit, and even an admin who attends only one cannot review before submission. A common attendee can submit. Verify a common attendee with the admin role can approve directly. Remove the submitter or delete and recreate their membership. Review access must disappear until another eligible submission.

Interrupt publication after creating the snapshot, then after writing one of two links. Confirm the decision remains unpublished and the next Calendar sync creates exactly one snapshot with one link per Meeting. Cancel a private Meeting and a shared Meeting. Check that the same people can still read the same versions.

Use real Postgres and Helix tests to race two approvals and a sync that read the old visibility. Expect one decision, one snapshot and a shared Meeting. Fail a Brain write during publication. Check that the row stays approved and unpublished. The publication step logs each failed approval and completes, so Workflows does not retry it. Start another Calendar Workflow run and wait for its `publish-meeting-approvals` step to finish, then check `published_at` and the snapshot. The run writes `idle` before it refreshes notes and publishes, so `idle` alone does not mean the retry ran. In the integration test, await `publishPendingMeetingApprovals` again instead. Verify the same version appears once. If a newer save arrives before retry, verify the old approval cannot publish the new text.

Run the publication regression test that interrupts the database reset after deleting the live Document. Refresh different text at the same Drive time while another Meeting detaches. The old approval must fail, exactly one new review must appear, and the replacement must stay private until that review is approved. Check that changing only the document label also blocks the old approval.

Record `PASS`, `FAIL` or `INCONCLUSIVE` for review, refusal, sharing, edits and cleanup. Name missing evidence separately from passing integration tests.

## Existing data

Do this once on every retained database. A Meeting saved before `attendee_user_ids` keeps its attendance only in `members` scope. `meetingAudience` reads that scope until the backfill copies it, so a sync that runs first, including one started by a Calendar connection, keeps the Meeting's attendees and live notes. Apply the database migration and deploy the Worker. Run the final backfill only after the deploy: a Calendar run on the previous code writes Meetings without `attendee_user_ids`, and a scan that precedes its last write misses them. A Calendar Workflow instance that started before the deploy can still be running, and Cloudflare does not document which code version it resumes on. Before the final `--apply`, run `npx wrangler workflows instances list <calendarSyncWorkflowName> --status <status>` for each active status, `queued`, `running`, `paused`, `waiting` and `waitingForPause`, with the name from `deploy-targets.mjs`. Wait for each instance created before the deploy to finish, or stop it with `npx wrangler workflows instances terminate <calendarSyncWorkflowName> <id>`. Set `HELIX_URL` and `HELIX_API_KEY` for that environment. Run `node scripts/backfill-meeting-attendees.mjs --dry-run` and review the counts. A non-zero exit lists in `invalidIds` the Meetings whose audience cannot be copied and must be repaired by hand. Run with `--apply` to copy `scope_user_ids` into `attendee_user_ids` on existing members-scoped Meetings. A Meeting that changed during `--apply` stays in `stillMissingIds`. Repair or rerun `--apply` until it exits 0 with empty `invalidIds` and `stillMissingIds`. Run a full Calendar sync so the lead copies populate `meeting_notes.organizer_user_id` and `calendar_meeting.attendee_user_ids`. Never infer the organizer from `lead_user_id`. Clear the pre-approval `meeting_notes.modified_time` checkpoints once so the next refresh processes existing notes. After the next sync, check the resulting requests. Once every retained database has been backfilled, remove the `members` scope read from `meetingAudience`. For disposable dev or staging data, a full resync can rebuild the Meetings.
