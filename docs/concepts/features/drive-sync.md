---
title: Drive folder choice for Brain copies
description: How a member chooses which personal Google Drive folders Garden will copy into the Brain.
status: current
owner: Tunji
last_reviewed: 2027-01-01
---

Design: [Syncing from connectors](../../proposals/c6-syncing-from-connectors.md).
Copy runtime: [Connector sync into the Brain](./connector-sync.md).

## What the feature does

A member with a personal Google Drive connection chooses My Drive or specific folders. The picker shows the files in each opened folder and marks which ones Garden can copy. Garden stores that choice and starts a C6 copy of Google Docs and Word `.docx` files in those folders.

## Why it works this way

Connecting Drive authorizes reads. Copying waits for an explicit folder choice, so Garden does not take everything the credential can see. The choice is private to the member who saved it. My Drive is stored as `root`, Google Drive's alias for that member's My Drive. Choosing My Drive drops any nested folder ids, because `root` already includes them.

Folder listing uses the member's personal OpenAPI Drive tools, the same connection class the [meeting notes reader](./meeting-notes.md) uses. Workspace Drive connections cannot set this choice.

Choice rows live in `connector_sync_choice` with connector `google_drive`. The picker API still speaks folder ids. Files are display-only. A Google Doc or Word `.docx` file is marked copyable. PDFs, legacy `.doc` files, and other files are marked skipped. When a nested folder is chosen, the matching My Drive child shows a small circle so a collapsed parent still shows that something inside it is selected. Reopening a folder refreshes that listing. Saving locks the checks until the save finishes. A save that confirmed folders before a disconnect cleared the choice is rejected so the member must save again. Disconnect keeps a run tombstone so that fence still works when both the old and new choice are empty. Nested marker ancestry from the tree wins over a later saved-ancestry refresh.

## Scope

In scope:

- List child folders of My Drive and nested folders.
- Show files in an opened folder, and mark Google Docs and Word `.docx` files as copyable.
- Mark a top-level folder when a nested folder inside it is chosen.
- Save, replace, or clear the folder choice.
- Start a C6 copy after save.
- Clear the choice and C6 copies when that member disconnects, deletes the Drive integration, or leaves the workspace.

Out of scope:

- Gmail, GitHub, and the open connector path.
- Sharing a choice with a team or the workspace.

## What the user sees

1. Connect personal Google Drive under Connections and open Manage.
2. Open the **My Drive** tab next to **OpenAPI**. Under **What Garden knows from it**, pick My Drive or folders in the tree. Opening a folder shows its files. Google Docs and Word `.docx` files say Copies. Other files say Skipped.
3. Save folder choice. Reloading Manage shows the same choice. A top-level folder with a nested choice shows a small circle. Garden starts the copy. The page shows whether that copy is running, then the count of copies, skips, and failures, or a reconnect prompt. A saved folder that is gone from Drive can still be removed from the saved list.
4. Saving with nothing selected stores an empty choice and copies nothing.
5. If Drive is disconnected or needs a new login, listing folders asks them to connect personal Drive.

## Where it lives

- Choice table `connector_sync_choice` in `packages/db/src/schema/connector-sync.ts`.
- Folder list reader `apps/web/src/lib/server/google-drive-folder-reader.ts`.
- Shared personal Drive OpenAPI calls `apps/web/src/lib/server/google-drive-openapi.ts`.
- Routes `apps/web/src/routes/api/drive-sync/folders.ts` and `apps/web/src/routes/api/drive-sync/selection.ts`.
- Picker `apps/web/src/features/connections/components/drive-folder-picker.tsx` on the **My Drive** tab in the Drive Manage drawer. Choice form, folder branch, and folder rows live beside it.
- Tab switcher `apps/web/src/features/connections/components/manage-drawer-body.tsx`.

## Data and permissions

Postgres stores workspace id, user id, connector, source id, and folder name. It stores no file text. Only the signed-in member can read or write their own rows. Listing folders runs as that member through Executor.

## How to verify it

Save no folders, reload Manage, and confirm the choice is empty. Open a folder and confirm its files appear, with Google Docs and Word `.docx` files marked Copies and other files marked Skipped. Choose one nested folder, collapse its parent, and confirm the top-level folder shows a circle. Save, reload, and confirm the nested choice and circle stay. Choose My Drive and confirm nested checks no longer apply. Disconnect Drive and confirm the saved rows are gone. The matching verification path is [Drive folder choice](../../../.agents/skills/verify/features/drive-sync.md).

## Gaps and follow-up

- Shared drives are not listed.
- Live Google proof needs a personal Drive connection.
