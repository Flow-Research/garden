---
title: Reusable connector sync into the Brain
description: Proposed shared architecture for copying chosen connector content into the Brain, starting with Drive and reusable by Gmail, GitHub, and later apps.
status: proposal
owner: Tunji
last_reviewed: 2026-12-16
---

This page records the reusable C6 runtime. Product rules stay in
[Syncing from connectors](./c6-syncing-from-connectors.md). Drive folder
choice already stores a member's pick in
[Drive folder choice](../concepts/features/drive-sync.md). The Drive copy
runtime is in [Connector sync](../concepts/features/connector-sync.md).
Calendar stays on [C7](../concepts/features/meeting-source.md).
Garden rows stay on [Brain sync](../concepts/features/brain-sync.md).

## What this architecture does

One Garden core copies chosen connector items into private Brain
Documents, keeps those copies current, and deletes them when the choice
or connection goes away. Each app plugs in as an adapter. The core owns
claim, skip, write, delete, retry, and disconnect. The adapter owns how
that app is listed, versioned, and read.

A new native app or a later open-path app adds an adapter. It does not
add a second Workflow, ledger, or Brain write path.

## Why this shape

C6 already locked the product rules: the connecting person chooses,
copies start at `user` scope, native apps pull through Executor on a
Workflow, and Drive is first. Those rules are app-agnostic. The current
Drive slice is not. It stores folders in a Drive table and has no copy
runtime yet. If Drive copy lands as a Drive-only Workflow, Gmail and
GitHub will copy that stack.

Calendar is the durable pattern to copy, not the product to extend.
`apps/web/src/calendar-sync-workflow.ts` claims one member, reads through
Executor, and writes the Brain. C7 still owns Meeting audience.
`apps/web/src/lib/server/brain-sync/` still owns Postgres outbox copies of
people, teams, tasks, and projects. GitHub issue import still owns Team
boards. C6 copies content those paths do not already own.

## Locked decisions

These answers were agreed on 2026-12-16.

- Choice, run state, and item versions live in shared connector-scoped
  tables. Drive folder ids, Gmail label ids, and GitHub repository ids
  fit the same choice row.
- One Workflow owns every C6 run. Payload is workspace, member, and
  connector. A typed adapter registry loads Drive, later Gmail, later
  GitHub.
- Copies use canonical type `c6` and value
  `c6:<connector>:<userId>:<itemId>`. Agent tools cannot write the `c6:`
  prefix. The earlier Drive-only key `gdrive-sync:<userId>:<fileId>` is
  replaced by the Drive case of this family.
- Drive folder choice lives on the shared choice table. The Drive picker
  stays.

Rejected alternatives:

- Extending Calendar sync. Meeting audience comes from the invite.
- Writing C6 copies through the Brain sync outbox. That path copies
  Garden rows, not connector content.
- Letting each adapter write the Brain. Scope, keys, skip, and delete
  would drift.

## Runtime

```mermaid
flowchart LR
  Chooser[Member chooser] --> Choice[Choice store]
  Choice --> Start[Start one sync]
  Cron[Hourly cron] --> Start
  Connect[Personal connect] --> Start
  Start --> Workflow[Connector sync Workflow]
  Workflow --> Adapter[App adapter]
  Adapter --> Executor[Executor as that member]
  Workflow --> Ledger[Item ledger]
  Workflow --> Brain[Brain addItem user scope]
```

1. The member saves a choice for one connector. Empty choice copies
   nothing.
2. Save, personal connect after a choice exists, and the hourly cron
   each start at most one Workflow for that workspace, member, and
   connector.
3. The Workflow claims the run-state row. A second start waits or exits.
4. The adapter lists items in the chosen sources, including nested
   sources when the app has them.
5. For each item the core compares the adapter version with the ledger.
   A match skips the body read and the Brain write.
6. A changed or new item is read, then written as a `document` with
   `user` scope for that member. The saved version moves only after the
   Brain write succeeds. If the source changed during the read, the step
   retries.
7. Items that left the chosen sources, or that the adapter reports
   deleted, lose their C6 copy and ledger row.
8. Disconnect or delete of that personal connection stops the sync and
   deletes that member's C6 copies, ledger, cursor, and choice for the
   connector.

Postgres stores choice ids, names, cursors, run ids, item ids, and
versions. It stores no file text, titles, or emails. The Brain stores the
copy. Logs store counts and error codes.

## Adapter contract

Every adapter implements the same operations. App details stay inside
the adapter.

| Operation | Core uses it to | Drive example | Gmail example | GitHub example |
| --- | --- | --- | --- | --- |
| List sources | Draw the chooser | Child folders of My Drive | Labels | Repositories the member can read |
| List items | First full copy and fallback | Files in chosen folders | Threads in chosen labels | Files, pull requests, discussions in chosen repos |
| Read item | Write or refresh a copy | Export text | Thread text | File, pull request, or discussion text |
| Item version | Skip unchanged | `modifiedTime` | history or message id | blob sha or `updated_at` |
| Change cursor | Incremental pull | Drive change feed | Gmail history | GitHub since cursor, or a full list if none exists |
| Stable item id | Brain key and ledger | Drive file id | thread id | repository id plus path or node id |

The adapter returns skip for items Garden cannot turn into text. Binary
files, images, and shortcuts count as skips. They do not become empty
Documents.

The adapter reads only through the member's personal Executor
connection. Workspace connections do not start C6. Credentials stay in
Executor.

Issue Tasks are out of this contract. Linked GitHub issues already become
Garden issues, and Brain sync copies those issues as Tasks.

## Chooser

Each connected personal app shows **What Garden knows from it**. The
chooser is app-specific. The saved choice is not. A choice row is
connector, source id, and display name. Drive already asks for My Drive
or folders. Gmail later asks for labels. GitHub later asks for
repositories. Until a choice is saved, the core copies nothing.

Removing a source deletes C6 copies that no remaining chosen source still
contains. The adapter answers that membership question. The core does
the delete.

## Open path

A later outside app uses this same core. The open-path contract in the
C6 proposal is the adapter contract plus auth. Pull stays the default.
Push is allowed only when the app cannot be polled. A webhook enqueues
the same Workflow. It does not write the Brain itself.

Gmail and GitHub native sync, when they start, are adapters on this
core. They are not a second design.

## Data and permissions

Proposed tables:

- Choice: workspace, member, connector, source id, name.
- Run state: workspace, member, connector, cursor, run id, status.
- Item ledger: workspace, member, connector, item id, version, Brain
  key.

Only the signed-in member reads or writes their rows. The Workflow reads
the app as that member. Brain reads keep the existing scope check. C6
writes `user` scope only. Preview stays off, matching Calendar sync.

## What phase 2 should build

The next Drive copy slice should land this core with the Drive adapter
only:

- Shared choice, run-state, and ledger tables.
- One connector sync Workflow and adapter registry.
- Drive adapter for list, export, version, and changes.
- Private Document copies, skip unchanged, updates, deletes, disconnect.
- Drive picker kept. Choice storage moved onto the shared table.

Gmail chooser, GitHub chooser, and the open path wait. They should need
adapters and UI, not a new runtime.

## How to verify the core

Drive remains the first proof, with the same cases as the C6 proposal.
Core tests should also show:

- A second connector can list, skip, write, and delete through the same
  Workflow without Drive types in the core.
- A C6 Drive copy does not overwrite a C7 notes Document for the same
  file.
- Disconnect clears only that member's rows for that connector.
- An empty choice writes nothing.

## Gaps and follow-up

- Gmail label mapping, GitHub file and pull request mapping, and the
  open-path auth details stay later adapter work.
- Sharing a C6 copy with a team or the workspace stays later work.
