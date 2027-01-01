---
title: Connector sync into the Brain
description: How Garden copies chosen personal connector content into private Brain Documents and keeps those copies current.
status: current
owner: Tunji
last_reviewed: 2027-01-01
---

Design: [Reusable connector sync](../../proposals/c6-connector-sync-architecture.md).
Product rules: [Syncing from connectors](../../proposals/c6-syncing-from-connectors.md).
Drive folder choice: [Drive folder choice](./drive-sync.md).

## What the feature does

A member who chose sources on a personal connector gets private Brain
Documents of the items Garden can turn into text. Later syncs skip
unchanged items, refresh changed items, and delete copies that left the
choice or the connection. Drive is the first adapter. Agents still read
live connector tools during a run. C6 is the save path.

## Why it works this way

One Workflow owns every C6 run. The payload is workspace, member, and
connector. A typed adapter registry loads Drive. Later apps add an
adapter, not a second Workflow or Brain write path.

Copies use canonical type `c6` and value
`c6:<connector>:<userId>:<itemId>`. A C6 Drive copy does not overwrite a
C7 notes Document keyed `gdrive:<fileId>`. Agent tools cannot write the
`c6:` or `gdrive:` prefixes.

The Drive adapter lists Google Docs and Word `.docx` files in the chosen
folders, including nested folders. Google Docs export as plain text.
Word `.docx` files download as stored bytes and extract through the Brain
Word reader. PDFs, legacy `.doc` files, and other Drive files are skipped.
Incremental Drive change tokens wait until those OpenAPI tools are on the
personal connection. Until then each run lists the chosen folders and
skips items whose Drive `modifiedTime` matches the ledger. A missing or
unreadable file, including a non-quota 403 or another unexpected error on
one file, is a per-file failure or skip; it does not mark the connection
for reconnect. Quota, auth misses, and folder-list 403s still stop the
run. Garden records a pending ledger row before it writes the Brain copy,
then stores `modifiedTime` after that write succeeds. Saving a choice, a
personal connect, and the hourly cron each start at most one Workflow.
The hourly job skips a member whose last sync is still running. An older
retry cannot change copies after a newer run or disconnect has claimed the
same member. The Workflow checks membership before it reads Drive. If the
person left, it deletes their choice and copies. Removing a member does
the same cleanup. Cleanup keeps trying later copies after one Brain delete
fails. Logs keep the original error type and code when a write, delete,
or Drive call fails.

## Scope

In scope:

- Shared choice, run-state, and item ledger tables.
- One connector sync Workflow and adapter registry.
- Drive list, export, skip, update, delete, and disconnect cleanup.
- Drive picker kept. Choice storage moved onto `connector_sync_choice`.

Out of scope:

- Gmail, GitHub content copy, and the open path.
- Team or workspace sharing.
- Changing C7 or Brain sync.

## What the user sees

1. They save a Drive folder choice. Garden starts a copy of Google Docs
   and Word `.docx` files in those folders. Manage shows that the copy is
   running, then the count of copies, skips, and failures, or a reconnect
   prompt.
2. Chat search for that member can find the private Documents after the
   copy finishes.
3. An empty choice copies nothing and deletes earlier copies for that
   connector.
4. Disconnect deletes that member's C6 Drive copies and ledger. It clears
   the folder choice first, then deletes Brain copies one by one. Each
   successful Brain delete commits its ledger row before the next item.
   If cleanup fails partway, remaining ledger rows stay for a later
   disconnect. A disconnect run tombstone stays so a stale folder save
   cannot restore the cleared choice. The final step clears leftover
   items only, so a save that landed during cleanup is kept.
5. Leaving the workspace deletes that member's Drive folder choice and
   C6 copies.

## Where it lives

- Tables `connector_sync_choice`, `connector_sync_run`, and
  `connector_sync_item` in `packages/db/src/schema/connector-sync.ts`.
- Core `apps/web/src/lib/server/connector-sync/run.ts`.
- Drive adapter `apps/web/src/lib/server/connector-sync/drive-adapter.ts`.
- Drive reader `apps/web/src/lib/server/google-drive-sync-reader.ts`.
- Workflow `apps/web/src/connector-sync-workflow.ts`.

## Data and permissions

Postgres stores choice ids, names, cursors, run ids, last-run counts,
item ids, and versions. It stores no file text, titles, or emails. Only the signed-in
member can read or write their rows. The Workflow reads Drive as that
member. C6 writes `user` scope only. Preview stays off.

## How to verify it

Run the core and Drive reader tests. Save no folders and confirm search
finds no C6 Document. Choose a folder with a Google Doc or Word `.docx`
file, wait for sync, and confirm that member can find it with
`brain_search`. Edit the file and confirm the next sync updates the copy.
Clear the folder choice and confirm the copies are gone. Disconnect Drive
and confirm the copies stay gone. Live Google proof needs a personal
Drive connection, `pnpm dev`, and Cloudflare AI for search.

## Gaps and follow-up

- Drive change-feed pulls.
- PDFs, legacy `.doc` files, and other text files besides Google Docs and Word `.docx`.
- Gmail and GitHub adapters.
- Shared drives in the folder picker.
