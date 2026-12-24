---
title: Syncing from connectors
description: Proposal for Garden to keep a private Brain copy of chosen content from connected apps, starting with Google Drive.
status: proposal
owner: Tunji
last_reviewed: 2026-12-17
---

This page records the C6 design. Drive folder choice is built and
documented in [Drive folder choice](../concepts/features/drive-sync.md).
The Drive copy runtime is in
[Connector sync](../concepts/features/connector-sync.md). A reusable
runtime for Drive and later apps is drafted in
[Reusable connector sync](./c6-connector-sync-architecture.md). Calendar events
and attached Gemini notes already reach the Brain through
[C7](../concepts/features/meeting-source.md). People, teams, tasks and
projects reach it through [Brain sync](../concepts/features/brain-sync.md).

## What the feature does

Garden keeps a read-only Brain copy of content from connected apps and keeps
that copy current. Nobody uploads the files by hand. When a member connects
an app, they choose what Garden copies. The copies start private to that
member. Agents can already open most apps through Executor while a run is
live. What they read is not saved. C6 saves it, so every later search can
find it.

## Locked decisions

These answers were agreed on 2026-12-16.

- The connecting person chooses what Garden copies. A team or workspace
  admin does not choose for them.
- A C6 copy defaults to `user` scope for that person. Sharing with a team
  or the workspace is later work, in the same family as C7 part 5.
- Native first apps pull. Garden reads the app through Executor on a
  Workflow. Push and webhooks wait for the open path, and only for apps
  that cannot be polled.
- The first native slice is Google Drive documents.

Calendar and Meet stay on C7. Their audience comes from the invite, not
from the C6 private default.

## Why it works this way

**Pull, same shape as Calendar.** `apps/web/src/calendar-sync-workflow.ts`
already starts after a personal OAuth mirror and again from an hourly cron.
C6 reuses that durable boundary. The Workflow claims one member's sync,
reads through Executor under that member's workspace and user identity,
and writes the Brain. Credentials stay in Executor. Garden never stores
provider tokens.

**Chooser and privacy.** Connecting an app authorizes reads. It does not
copy everything the credential can see. The person picks the sources on
the connector page, in the "What Garden knows from it" part of that page.
Until they pick, Garden copies nothing. Each copy is visible only to the
member who chose it. An agent reading with that member's Brain scope can
find it. Another member cannot.

**Skip unchanged files.** A re-sync that re-reads every file will burn
Drive quota and Brain writes. Postgres stores the source version of the
last saved copy. For Drive that version is `modifiedTime`. The reader
compares metadata first. If the version matches, Garden skips export and
the Brain write. `apps/web/src/lib/server/google-drive-reader.ts` already
does this for Gemini notes. C6 uses the same rule for chosen files.

**One source key, two writers.** Meeting notes already store Documents at
`gdrive:<fileId>` with the Meeting audience. A C6 copy of the same Drive
file must not overwrite that Document or widen its audience. C6 keys a
member's private copy as `c6:google_drive:<userId>:<fileId>`. C7 keeps
`gdrive:<fileId>`. A later share can add members to the C6 copy. It does
not merge the two keys.

**Reserved keys.** `packages/brain/src/domain/keys.ts` reserves `user:`,
`team:`, `task:` and `project:` because `addItem` matches a Note by
canonical value alone. C6 adds `c6:` to that list, and treats
`gdrive:` as owned by C7. Agent tools cannot write those prefixes.

## Scope

In scope for the Drive slice:

- Personal `google_drive` connection. A workspace Drive connection does
  not start this sync, matching the notes reader.
- Folder picker in the Drive Manage drawer. The person can choose My Drive
  or specific folders, including nested folders. Removing a folder later
  deletes that member's C6 copies of files that no remaining chosen folder
  still contains.
- Read-only copies of files Garden can turn into text. Google Docs export
  to plain text, the same path notes already use. Word `.docx` files
  download and extract through the Brain Word reader. PDFs, legacy `.doc`
  files, images and shortcuts are skipped and counted, not stored as empty
  Documents.
- Shared drives only when Drive returns enough metadata to name the file
  and version. Notes skip shared-drive files because they have no owner
  email for the organizer check. C6 has no organizer check, so a readable
  shared-drive file in a chosen folder can copy.
- Stable key, `document` type, `user` scope, updates, trash and deletes.
- Incremental pull after the first full read of the chosen folders.
- Disconnect stops the sync and deletes that member's C6 Drive copies.

Out of scope for the Drive slice:

- Gmail, GitHub content copy, and the open-path contract. Those follow
  this contract, not a second design.
- Changing C7 Calendar, Meet notes, or Brain sync of Postgres rows.
- Copying GitHub issues as Tasks. Linked repositories already create
  Garden issues, and Brain sync copies those issues as Tasks.
- Team or workspace sharing, approval, Inbox review, embeddings, and a
  dedicated Drive browser in Garden.
- Letting an agent run write connector content into the Brain. Runs still
  read live tools. C6 is the save path.

## What the user sees

1. They connect personal Google Drive under Connections.
2. The Drive page asks which folders Garden should copy. Nothing is
   copied until they save a choice.
3. The first sync copies the current files in those folders. The page
   shows that the sync is running, then the count of copies, skips and
   failures.
4. Later syncs update changed files, add new files in those folders, and
   remove copies of files that were trashed, deleted, or moved out.
5. In Chat, that member or an agent acting with their Brain scope can
   search the copied Documents. Another member cannot.
6. If Drive needs new authorization, the page asks them to reconnect.
   Copies already saved stay until they disconnect or remove the folder.
7. Disconnect deletes the C6 copies and the sync ledger for that member.

## Drive sync

Garden pulls. A Workflow owns the durable run, matching Calendar.

1. Saving a folder choice, connecting Drive after a choice exists, and
   the hourly cron each start at most one Workflow for that member.
2. The first run lists files in the chosen folders, including nested
   folders. It records each file id and `modifiedTime` in Postgres. It
   exports a file only when the ledger has no matching version.
3. Later runs use Drive's change feed for that member. A change outside
   the chosen folders is ignored. A change inside a chosen folder updates
   or deletes that one copy. If Drive expires the change token, Garden
   lists the chosen folders again and still skips files whose
   `modifiedTime` matches the ledger.
4. Export follows the notes reader: read metadata, skip when
   `modifiedTime` matches, export, then read `modifiedTime` again. If the
   file changed during export, the step retries. The saved version only
   moves forward.
5. The writer calls `addItem` with type `document`, Note storage,
   canonical type `c6`, and value `c6:google_drive:<userId>:<fileId>`.
   The Drive name is the label. The exported text is the body, with the
   same email stripping notes already apply. Scope is `user` for the
   connecting member. No C3 link is written in this slice. `AUTHORED_BY`
   waits until Garden can match a Drive owner to a workspace Person
   without guessing.
6. Postgres holds the shared C6 choice, cursor, run id, and per-item
   versions. It holds no file text, titles or emails. The Brain holds the
   copy.

The notes reader today allows only `drive.files.get` and
`drive.files.export`. Drive sync also needs list reads and Word `.docx`
downloads through `drive.files.get` with `alt=media` on the same personal
Executor connection. Those tools stay read-only.

## Open path, after Drive

Apps Garden does not support natively, including the 3 December list,
come through a contract outside developers build against. Garden does not
add a new native sync for each of those apps.

The contract requires:

- a stable source key for each item, so a re-sync updates the item
- one of the seven core types, and only the allowed C3 links through
  `linkItems`
- a scope on each item
- updates and deletes, not only inserts
- a source version, so an unchanged item is skipped
- credentials that stay in Executor and never pass through the
  integration

The first contract version still defaults copies to the connecting
person. Push is allowed on this path when the app cannot be polled.
Garden still pulls when the app only offers an API.

Gmail and GitHub native sync, when they start, use this same contract
inside Garden. They do not invent a second write path.

## Data and permissions

- Only the connecting member can set or clear that member's folder
  choice.
- The Workflow reads Drive as that member. It does not borrow another
  member's Drive connection.
- Brain reads use the existing scope check in
  `packages/brain/src/domain/scope.ts`. C6 writes `user` scope only.
- Logs record counts, error types and codes. They do not record file
  names, text, emails or tokens.
- Preview stays off, matching Calendar sync. Preview shares staging
  Postgres and has its own Executor credentials.

## Delivery order

1. This proposal.
2. Drive folder choice. Built: Manage drawer, `connector_sync_choice`, list
   and save APIs. See [Drive folder choice](../concepts/features/drive-sync.md).
3. Shared connector sync core plus the Drive adapter: ledger, Workflow,
   private Document copies, skip unchanged, updates and deletes. Built.
   See [Connector sync](../concepts/features/connector-sync.md).
4. Gmail, then GitHub content that is not already a Brain Task, as
   adapters on that core.
5. Open-path contract and one outside app, on the same core.

## How to verify it

Drive slice proof, once built:

- Connect Drive and save no folder. Search finds no C6 Document.
- Choose one folder with two Docs. Both appear for that member. A second
  member cannot find them.
- Edit one Doc. The next sync updates that copy and does not re-export
  the unchanged Doc.
- Trash a copied file. The next sync deletes that member's C6 copy and
  leaves any C7 notes Document for the same file id in place.
- Disconnect Drive. The C6 copies are gone.

Reader and ledger tests cover skip, export retry, key isolation from
`gdrive:<fileId>`, and scope. Live Google proof needs a personal Drive
connection. The runtime those tests cover is the shared core in
[Reusable connector sync](./c6-connector-sync-architecture.md).

## Gaps and follow-up

- Sharing a C6 copy with a team or the workspace.
- Gmail thread mapping onto `document`, including which labels the person
  chooses.
- GitHub files, pull requests and discussions, kept distinct from issue
  Tasks.
- Open-path auth, rate limits and a sample integration.
- Matching Drive owners to Person items for `AUTHORED_BY`.
- Semantic search over synced Documents.
