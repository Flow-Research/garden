# Drive folder choice

## Sub-features

- A member with personal Google Drive connected opens Manage and sees **OpenAPI** and **My Drive** tabs.
- The **My Drive** tab shows **What Garden knows from it**.
- They can choose My Drive or nested folders, then save. The choice survives reload.
- Opening a folder shows its files. Google Docs and Word `.docx` files say Copies. Other files say Skipped.
- A nested choice marks the matching top-level folder with a small circle.
- Saving with nothing selected stores an empty choice.
- A saved folder that Drive no longer lists can still be removed.
- Reopening a folder lists its current Drive children.
- Checks stay locked while Save folder choice is in flight.
- A save started before disconnect cannot restore the cleared choice.
- An empty save started before disconnect still fails after the disconnect tombstone lands.
- Disconnecting Drive clears the saved rows and keeps the disconnect run tombstone.
- Manage shows whether the copy is running, then the count of copies, skips, and failures, or a reconnect prompt.
- Leaving the workspace clears the saved Drive folder choice.
- Nested marker circles keep branch ancestry when saved ancestry also refreshes.
- Workspace Drive does not show the picker.

## How to get to it (user POV)

1. Connect personal Google Drive under Connections.
2. Open **Manage** on that personal Drive connection.
3. Open the **My Drive** tab. Under **What Garden knows from it**, open a folder, confirm files appear, pick folders, and press **Save folder choice**.
4. Reload Manage and confirm the same folders stay selected. If a nested folder is selected, confirm the top-level folder shows a circle.
5. Disconnect Drive, reconnect, and confirm the previous choice is gone.

## Driving it with the Garden verification workflow

Run the unit tests first:

- `pnpm --filter @garden/web exec vitest run src/lib/server/google-drive-folder-reader.test.ts src/lib/server/drive-sync/save-selection-service.test.ts src/features/connections/components/drive-folder-picker.test.tsx src/features/connections/components/manage-drawer-drive-tabs.test.tsx`

Then drive steps 1 to 5 in a browser against `pnpm dev`. Live folder listing needs a personal Google Drive OAuth connection.

## Gotchas

- Listing folders uses the member's personal Drive tools. A workspace Drive connection cannot set this choice.
- Choosing My Drive stores only `root`. Nested checks no longer apply.
- Saving a choice starts the C6 copy. An empty choice copies nothing.
- Preview stays off for the copy Workflow, matching Calendar sync.

Report `PASS`, `FAIL`, or `INCONCLUSIVE` for the scenario. A missing OAuth connection or unavailable local stack prevents a complete user-flow check.
