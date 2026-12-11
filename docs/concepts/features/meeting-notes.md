---
title: Google Drive meeting notes reader
description: How Garden reads a Gemini notes document through a member's Google Drive connection.
status: current
owner: '@devrapture'
last_reviewed: 2026-12-08
---

The meeting notes reader takes a Drive file ID, an ordered list of eligible workspace members, and the last known Drive modification time. It checks each member's personal Google Drive connections in order and stops at the first unchanged document or successful export. Only tests call the reader today. C7 part 4b will connect it to Meetings. [Related issue #512](https://github.com/Flow-Research/garden/issues/512)

## Data and permissions

The caller decides which members are eligible. For each listed member, the reader opens an Executor session scoped to the workspace and that member. It reuses the member's existing Google Drive connection and OAuth grant. The reader allows only `drive.files.get` for metadata and `drive.files.export` for plain text. Workspace-owned connections are excluded. [Connector architecture](../architecture/connectors.md)

Before exporting, the reader checks Drive metadata for the requested file, including on shared drives. The file must be an untrashed Google Doc whose Drive name ends with `- Notes by Gemini`. Checking the name in Drive prevents someone from bypassing the filter by changing a Calendar attachment title.

If the modification time matches the caller's last known value, the reader skips the export. A successful export returns the text, Drive name, member ID, and modification time from before the export so a concurrent edit can be picked up on the next read. The reader writes no data and keeps document content and names out of logs and errors.

## How to verify it

Run `pnpm --filter @garden/web test google-drive-reader read-notes`. The tests exercise the metadata check, export, personal connection scoping, and member order. If all eligible connections are unavailable, the reader returns `unavailable`. If any attempt fails temporarily and no connection succeeds, the reader returns a typed error for the caller to retry.
