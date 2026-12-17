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
- A per-file export 403 fails that file and continues the run.
- One Brain delete failure does not stop cleanup of the remaining copies.

## How to get to it (user POV)

1. Connect personal Google Drive and save a folder choice in Manage.
2. Wait for the copy to finish.
3. Search the Brain as that member and find the copied Document.
4. Disconnect Drive and confirm the copy is gone.

## Driving it with the Garden verification workflow

Run the unit tests first:

- `pnpm --filter @garden/web exec vitest run src/lib/server/connector-sync/run.test.ts src/lib/server/connector-sync/disconnect.test.ts src/lib/server/connector-sync/keys.test.ts src/lib/server/google-drive-sync-reader.test.ts src/lib/server/drive-sync/save-selection-service.test.ts`

Then drive the user path in a browser against `pnpm dev`. Live copy needs a personal Google Drive OAuth connection.

## Gotchas

- Copy uses the member's personal Drive tools. A workspace Drive connection cannot list or export those files.
- The first Drive slice copies Google Docs as plain text and Word `.docx` files as extracted text. PDFs, legacy `.doc` files, and other files stay in Drive.
- Preview does not run the copy Workflow, matching Calendar sync.

Report `PASS`, `FAIL`, or `INCONCLUSIVE` for the scenario. A missing OAuth connection or unavailable local stack prevents a complete user-flow check.
