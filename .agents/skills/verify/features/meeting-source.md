# Google Calendar meeting source

## Setup

Use the local offline stack with Postgres, Helix and chat model/embedding support. Configure `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` for the local OAuth callback, and enable the Google Calendar API in that Google project. Use three test members in one workspace with separate browser sessions. Give each access to a chat agent with permission to read the Brain. Use Calendar addresses matching the first two members' Garden emails.

## User path

1. Create a Google Calendar event with a unique title on the first member's primary calendar. Set its start for today so it falls within the first sync's 90-day import window. Invite the second member and accept the invitation from their calendar. Connect **Google Calendar** as each member from **Connections**. Confirm both show a personal connection.
2. Wait for both attendees' initial Calendar sync Workflows to finish. In local Postgres, confirm both members' `calendar_sync_state` rows have `status = 'idle'` and a `last_synced_at` from this test run. Then ask each member's chat agent to call `brain_search` with the exact title. Inspect the tool output. Both members should get one Meeting with the same item ID and both Garden names. The third member should get zero matching Meetings.
3. Decline on the second member's Google Calendar. Invoke the 10-minute schedule locally and wait for both connected members' scheduled Calendar sync Workflows to finish. In local Postgres, confirm both `calendar_sync_state` rows have `status = 'idle'` and a `last_synced_at` from this scheduled run. Then repeat the searches. The organizer should still get the same Meeting, and the second and third members should get no matching result.
4. Verify the stored Meeting has only the organizer in its `members` scope and only one outgoing `ATTENDED_BY` link. Save the action, expected and observed results, and sanitized evidence under the path in [Verify Garden](../SKILL.md).

Cloudflare local development runs Cron Triggers on demand. Invoke the configured schedule on the local Vite port. [Test Cron Triggers locally](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

```sh
curl -fsS 'http://localhost:3000/cdn-cgi/handler/scheduled?cron=%2A%2F10%20%2A%20%2A%20%2A%20%2A&format=json'
```

Report `PASS`, `FAIL`, or `INCONCLUSIVE` for the scenario. A missing OAuth connection, missing search tool invocation, or unavailable database/model prevents a complete user-flow check.
