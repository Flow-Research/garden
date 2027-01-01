# Connector sync

## Sub-features

- Saving a Drive folder choice starts a C6 copy of Google Docs and Word `.docx` files in those folders.
- An empty choice copies nothing.
- An unchanged Doc is skipped on the next run.
- Disconnect deletes that member's C6 copies. A failed cleanup can be retried after the Drive connection is gone.
- A successful Brain delete on disconnect keeps its ledger row removed even if a later item fails.
- Disconnect clears the folder choice before Brain deletes, and does not wipe a choice saved during cleanup.
- Disconnect reports failure when another run supersedes the final item clear.
- A copy is recorded as pending before the Brain write, so cleanup can still find an interrupted first copy.
- A per-file export 403 or unexpected Drive error fails that file and continues the run.
- One Brain delete failure does not stop cleanup of the remaining copies.
- The hourly cron skips a member whose sync is still running.
- An older retry cannot take over a newer run or a disconnect.
- Leaving the workspace deletes that member's folder choice and C6 copies.
- Manage shows whether the copy is running, then the count of copies, skips, and failures, or a reconnect prompt.

## How to get to it (user POV)

1. Connect personal Google Drive and save a folder choice in Manage.
2. Wait for the copy to finish.
3. Search the Brain as that member with `brain_search` and find the copied Document.
4. Edit the file, wait for the next sync, and confirm the copy changed.
5. Clear the folder choice and confirm the copy is gone.
6. Disconnect Drive and confirm the copy stays gone.

## Driving it with the Garden verification workflow

Run the unit tests first:

- `pnpm --filter @garden/web exec vitest run src/lib/server/connector-sync/run.test.ts src/lib/server/connector-sync/disconnect.test.ts src/lib/server/connector-sync/keys.test.ts src/lib/server/connector-sync/queries.test.ts src/lib/server/connector-sync/schedule.test.ts src/lib/server/google-drive-sync-reader.test.ts src/lib/server/drive-sync/save-selection-service.test.ts src/features/connections/components/drive-folder-picker.test.tsx src/server.test.ts`

Then drive the user path in a browser against `pnpm dev`. Live copy and `brain_search` need a personal Google Drive OAuth connection and Cloudflare AI. `pnpm dev:offline` turns that search AI off.

## Gotchas

- Copy uses the member's personal Drive tools. A workspace Drive connection cannot list or export those files.
- The first Drive slice copies Google Docs as plain text and Word `.docx` files as extracted text. PDFs, legacy `.doc` files, and other files stay in Drive.
- Preview does not run the copy Workflow, matching Calendar sync.

Report `PASS`, `FAIL`, or `INCONCLUSIVE` for the scenario. A missing OAuth connection or unavailable local stack prevents a complete user-flow check.
