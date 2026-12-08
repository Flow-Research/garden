# Google Calendar meeting source

## Setup

Use the local offline stack with Postgres, Helix, and chat model and embedding support. Configure `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` for the local OAuth callback, and enable the Google Calendar API in that Google project. Use three test members in one workspace with separate browser sessions. Give each access to a chat agent with permission to read the Brain. Use Calendar addresses that match the Garden emails of the two invited members, Ada and Tunde. Use a fourth Google account outside the workspace as the organizer.

## User path

1. Create an event with a unique title on the organizer's primary calendar. Set its start for today so it falls within the initial 90-day sync window. Invite Ada and Tunde and leave guest-list visibility enabled. Connect **Google Calendar** as Ada in **Connections**. Leave Tunde's Calendar disconnected.
2. Wait for Ada's initial Calendar sync. In local Postgres, confirm her `calendar_sync_state` row has `status = 'idle'` and a `last_synced_at` from this run. Ask each member's chat agent to call `brain_search` with the event title. Ada and Tunde should find the same Meeting ID, with both Garden names. The third member should get zero matching Meetings. Check that the stored Meeting has exactly Ada and Tunde in its `members` scope and an outgoing `ATTENDED_BY` link to each Person.
3. Move the event on the organizer's calendar. Invoke the local 10-minute schedule and wait for Ada's next sync. Check that the same Meeting now has the new start time.
4. Decline from Tunde's Google Calendar while his Garden connection is still disconnected. Invoke the schedule again and wait for Ada's sync. Repeat the searches. Ada should find the same Meeting. Tunde and the third member should find no matching Meeting. Check that only Ada remains in the scope and only her Person has an `ATTENDED_BY` link.
5. Save the action, expected and observed results, and sanitized evidence under the path in [Verify Garden](../SKILL.md).

Repeat steps 1–4 using a workspace member as the organizer with their Calendar disconnected. The organizer also appears in the audience and has an `ATTENDED_BY` link, including after Tunde declines. Keep the third member off the invite and confirm they still get no result.

Cloudflare local development runs Cron Triggers on demand. Invoke the configured schedule on the local Vite port. [Test Cron Triggers locally](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

```sh
curl -fsS 'http://localhost:3000/cdn-cgi/handler/scheduled?cron=%2A%2F10%20%2A%20%2A%20%2A%20%2A&format=json'
```

Report `PASS`, `FAIL`, or `INCONCLUSIVE` for the scenario. A missing OAuth connection, missing search tool invocation, or unavailable database or model prevents a complete user-flow check.
