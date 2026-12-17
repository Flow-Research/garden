---
title: Drive folder choice for Brain copies
description: How a member chooses which personal Google Drive folders Garden will copy into the Brain.
status: current
owner: Tunji
last_reviewed: 2026-12-16
---

Design: [Syncing from connectors](../../proposals/c6-syncing-from-connectors.md).
Copy runtime: [Connector sync into the Brain](./connector-sync.md).

## What the feature does

A member with a personal Google Drive connection chooses My Drive or specific folders. Garden stores that choice and starts a C6 copy of Google Docs in those folders.

## Why it works this way

Connecting Drive authorizes reads. Copying waits for an explicit folder choice, so Garden does not take everything the credential can see. The choice is private to the member who saved it. My Drive is stored as `root`, Google Drive's alias for that member's My Drive. Choosing My Drive drops any nested folder ids, because `root` already includes them.

Folder listing uses the member's personal OpenAPI Drive tools, the same connection class the [meeting notes reader](./meeting-notes.md) uses. Workspace Drive connections cannot set this choice.

Choice rows live in `connector_sync_choice` with connector `google_drive`. The picker API still speaks folder ids.

## Scope

In scope:

- List child folders of My Drive and nested folders.
- Save, replace, or clear the folder choice.
- Start a C6 copy after save.
- Clear the choice and C6 copies when that member disconnects or deletes the Drive integration.

Out of scope:

- Gmail, GitHub, and the open connector path.
- Sharing a choice with a team or the workspace.

## What the user sees

1. Connect personal Google Drive under Connections and open Manage.
2. Under **What Garden knows from it**, pick My Drive or folders in the tree.
3. Save folder choice. Reloading Manage shows the same choice. Garden starts the copy.
4. Saving with nothing selected stores an empty choice and copies nothing.
5. If Drive is disconnected or needs a new login, listing folders asks them to connect personal Drive.

## Where it lives

- Choice table `connector_sync_choice` in `packages/db/src/schema/connector-sync.ts`.
- Folder list reader `apps/web/src/lib/server/google-drive-folder-reader.ts`.
- Routes `apps/web/src/routes/api/drive-sync/folders.ts` and `apps/web/src/routes/api/drive-sync/selection.ts`.
- Picker `apps/web/src/features/connections/components/drive-folder-picker.tsx` in the Drive Manage drawer.

## Data and permissions

Postgres stores workspace id, user id, connector, source id, and folder name. It stores no file text. Only the signed-in member can read or write their own rows. Listing folders runs as that member through Executor.

## How to verify it

Save no folders, reload Manage, and confirm the choice is empty. Choose one folder, save, reload, and confirm it stays selected. Choose My Drive and confirm nested checks no longer apply. Disconnect Drive and confirm the saved rows are gone. The matching verification path is [Drive folder choice](../../../.agents/skills/verify/features/drive-sync.md).

## Gaps and follow-up

- Shared drives are not listed.
- Live Google proof needs a personal Drive connection.
