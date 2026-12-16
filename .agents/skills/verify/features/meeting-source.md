# Google Calendar meeting source

## Setup

Use the local offline stack with Postgres, Helix, and chat model and embedding support. Configure `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` for the local OAuth callback, and enable the Google Calendar API in that Google project. Use three test members in one workspace with separate browser sessions. Give each access to a chat agent with permission to read the Brain. Use Calendar addresses that match the Garden emails of the two invited members, Ada and Tunde. Use a fourth Google account outside the workspace as the organizer.

## User path

1. Create an event with a unique title on the organizer's primary calendar. Set its start for today so it falls within the initial 90-day sync window. Invite Ada and Tunde and leave guest-list visibility enabled. Connect **Google Calendar** as Ada in **Connections**. Leave Tunde's Calendar disconnected.
2. Wait for Ada's initial Calendar sync. In local Postgres, confirm her `calendar_sync_state` row has `status = 'idle'` and a `last_synced_at` from this run. Ask each member's chat agent to call `brain_search` with the event title. Ada and Tunde should find the same Meeting ID, with both Garden names. The third member should get zero matching Meetings. Check that the stored Meeting has exactly Ada and Tunde in its `members` scope and an outgoing `ATTENDED_BY` link to each Person.
3. Move the event on the organizer's calendar. Invoke the local five-minute schedule and wait for Ada's next sync. Check that the same Meeting now has the new start time.
4. Decline from Tunde's Google Calendar while his Garden connection is still disconnected. Invoke the schedule again and wait for Ada's sync. Repeat the searches. Ada should find the same Meeting. Tunde and the third member should find no matching Meeting. Check that only Ada remains in the scope and only her Person has an `ATTENDED_BY` link.
5. Save the action, expected and observed results, and sanitized evidence under the path in [Verify Garden](../SKILL.md).

Repeat steps 1–4 using a workspace member as the organizer with their Calendar disconnected. The organizer also appears in the audience and has an `ATTENDED_BY` link, including after Tunde declines. Keep the third member off the invite and confirm they still get no result.

Cloudflare local development runs Cron Triggers on demand. Invoke the configured schedule on the local Vite port. [Test Cron Triggers locally](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

```sh
curl -fsS 'http://localhost:3000/cdn-cgi/handler/scheduled?cron=%2A%2F5%20%2A%20%2A%20%2A%20%2A&format=json'
```

Without `time`, the delivery uses the current time. It refreshes only notes for Meetings that started in the last four hours, or that started in the last day and have no saved text, and it runs no access expiry. A top-of-hour `time` in milliseconds runs access expiry and retries failed calendars. Each member's weekly notes check runs once an hour at a five-minute slot derived from their user ID by `notesSchedule` in `apps/web/src/lib/server/meeting-source/schedule.ts`. That delivery refreshes notes from the last seven days, or all notes at the member's daily hour. To run it, set `USER_ID` to the member and pass their slot's `time`. To refresh all notes at any time, reconnect Google Calendar. Every run reuses the Workflow IDs of its scheduled time, so subtract `3600` from `hour` before each further hourly run. A Meeting that started more than seven days ago is checked only at the member's daily hour, so reconnect Google Calendar before each of its notes syncs instead.

```sh
hour=$(( $(date +%s) / 3600 * 3600 ))
slot=$(node -e 'let h=0;for(const c of process.argv[1])h=(h*31+c.charCodeAt(0))>>>0;console.log(Math.floor(h/24)%12*300)' "$USER_ID")
curl -fsS "http://localhost:3000/cdn-cgi/handler/scheduled?cron=%2A%2F5%20%2A%20%2A%20%2A%20%2A&time=$(( hour + slot ))000&format=json"
```

Report `PASS`, `FAIL`, or `INCONCLUSIVE` for the scenario. A missing OAuth connection, missing search tool invocation, or unavailable database or model prevents a complete user-flow check.

## Gemini notes user path

Use the same organizer and invitees with Google Drive API enabled. Connect personal Calendar for the member whose copy becomes lead. Start with that member’s Drive disconnected. Use real Gemini notes when available. A test Google Doc must be owned by the event organizer, named `Test - Notes by Gemini`, and attached to the organizer’s event. Put a unique search phrase, two lines, and a test email address in the Doc. Never include notes text, titles, emails, tokens or credentials in logs or committed evidence.

1. In **Connections**, confirm the connected personal Calendar card shows exactly **Connect Google Drive to bring in meeting notes**. Reload and confirm no prompt appears while connection data is loading. Click the prompt and complete the existing personal Drive flow. Confirm it disappears. A Workspace Drive connection alone must not hide it. Repeat with a native `google-drive` connection if available.
2. Sync Calendar. For notes on a Meeting that has not started yet, or that started more than four hours ago, use the member’s weekly notes delivery above for every notes sync below. For a Meeting that started more than seven days ago, reconnect Google Calendar before each notes sync below. Confirm its row becomes `idle` with a new token before notes work starts. Check that `meeting_notes` holds the workspace, Meeting key, file ID, lead copy identity and modification time, with no notes text or emails. Confirm the Brain has one Note storage Document keyed `gdrive:<fileId>` and one `HAS_NOTES` link from the Meeting. Its scope must equal the Meeting’s audience; label and body contain no email, and the body retains the two lines.
3. Search as Ada, Tunde and the uninvited member. Only Ada and Tunde may read the notes. Rerun sync without changing the Doc and confirm no duplicate Document or export. Edit the Doc without changing the event and sync again. The same Document must receive the edit and a new modification time.
4. Make the lead’s Drive unable to read the Doc but leave an invited current member’s personal Drive able to read it. Edit the Doc, since an unchanged modification time skips export, then sync and confirm that member becomes the content origin actor. Remove all eligible Drive access and sync again. The prior version must remain. A readable connection belonging only to the uninvited member must never be tried.
5. Decline as Tunde, then sync Ada’s active lead copy. Tunde must lose both Meeting and notes access. Reinvite and sync; access returns. Remove Tunde from the invite and sync; access goes again. Repeat cancellation of just Tunde’s copy and incomplete-list access expiry. Cancelling the entire Meeting must retain its notes, link and row.
6. Remove the attachment from an active lead copy and sync. Confirm `HAS_NOTES` is removed, the unused source Document is deleted, and the tracking row is removed. Attach one organizer-owned file to two Meetings with partly overlapping audiences. Only their common members may read it. With no common member the Document is deleted. Removing one attachment must not delete a Document still used by the other Meeting.
7. Attach a Gemini-titled Doc owned by somebody other than the organizer, then one from a shared drive. Neither may be exported. Other attached Docs, prefix-only Gemini titles and missing file IDs must be ignored. A non-lead guest’s private attachment must not create a row. Sync a new confirmed lead and check that stored lead columns change.
8. Force one notes read to fail temporarily while another Doc succeeds. Calendar must remain idle with its new token, and the other Doc must still refresh. A Doc exceeding the complete serialized Helix request limit must preserve its last version and modification time, with no truncation.

Run the real Postgres and Helix integration suite for interleavings that are not reproducible through normal clicks: removal during fetch, placeholder creation and immediately before text save; failure after a Meeting write but before notes access reconciliation, where the removed member must already have lost notes access, including when a notes refresh saves between narrowing and a Meeting write that fails; a guest save of the unchanged Meeting while the organizer's narrowing is in flight, which must keep the pending audience; a new Meeting attaching a shared file, where members of only the other Meeting must lose access before it publishes, including on a retry after the attach failed before narrowing; a deleted Meeting sharing a file with another Meeting; an older export saved after a newer one; deletion and retry; and a narrow source delete refusing uploaded files. Inspect the Document revision before the Meeting read in those tests. A mocked Brain cannot prove these access races.

Before testing calendars synced before this feature, perform one full Calendar resync to discover attachments on older Meetings. Before PR #530, no real Gemini notes were detected by the attachment title rule.

Record `PASS`, `FAIL` or `INCONCLUSIVE` for sync, edit and guest-decline proof, and name any untested path. When `GOOGLE_CLIENT_ID` or `GOOGLE_CLIENT_SECRET` is empty, report real-account verification as `INCONCLUSIVE`; do not print either value.
