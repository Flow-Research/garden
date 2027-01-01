---
title: Brain item types
description: How Brain uses semantic item types beside its storage labels.
status: current
owner: '@Flow-Research/security'
last_reviewed: 2026-12-22
---

## What the feature does

Brain items can carry one of seven semantic types: `person`, `team`, `project`, `task`, `meeting`, `document`, or `decision`. The type helps Garden connect records from Postgres and outside sources. The existing `kind` field and the `file`, `section`, and `note` storage labels keep their current meaning.

## Why it works this way

The semantic type is a separate top-level property. Garden validates it on write. A missing or unknown type on read becomes no type. Garden does not store a special value for an untyped item.

The Brain item model keeps shared search and source fields. `label` holds the item name or title. `body` holds searchable text. `canonical.type` names the source, and `canonical.value` holds the id in that source. `occurredAt` holds an event time. `origin.actor` and `origin.at` identify the actor and time of a write. `revision` identifies the last save of an item that several writers share, such as a Meeting. Tasks can also carry `taskStatus` and `assigneeAgentId`. Only Meetings can carry `attendeeUserIds`.

## Scope

In scope:

- Declare the seven core semantic types.
- Set `document` on uploaded file parents. Keep section children untyped.
- Backfill existing file parents by setting only `type=document`.
- Keep agents from setting a type through Brain tools, write-back, or metadata updates.
- Define the 13 core relationship names, validate their endpoint types, and read one relationship in one direction.

Out of scope:

- Create a Project table or copy Project rows.
- Add custom types or their registry.
- Write native Brain links from external records or approved content. Other Garden services own those writes.
- Add a type filter to search. It can use Helix SDK 4.1.0 `textSearchWith` ([PR #968](https://github.com/HelixDB/helix-db/pull/968)), which ranks only the type-filtered set. Helix v0.0.21 runs it, locally and in the deployed Brain. Keep this as separate work. Do not filter after ranking.

## Thin-copy fields

- **Person:** Set `canonical.value` to `user:<user.id>` and store `user.name` in `label`. Brain keyword search uses the workspace-scoped Note label index, so renaming a Person updates the name that matches search. All Person writes go through `apps/web/src/lib/server/brain-person.ts`. The writer checks workspace membership and holds a Postgres transaction-scoped advisory lock for the workspace and user until the Brain write completes. Email stays in Postgres. Match calendar attendees against the database during ingestion.
- **Team:** Use `team.id` as the source id, `team.name` as the searchable `label`, and `team.description` as searchable `body`. Links connect Teams to members and tasks.
- **Project:** Declare the type. Do not create a copy in C2.
- **Task:** Use `issue.id` as the source id. Map `issue.title` to the searchable `label`, `issue.description` to searchable `body`, and `issue.status` to `taskStatus`. Map `issue.assignee_id` to `assigneeAgentId` only when `issue.assignee_type` is `agent`. Links connect the Task to its Team, parent Task, Project, and human assignee.
- **Meeting:** Store Meetings under the Note storage label. Set `canonical.type` to `gcal` and use `gcal:<iCalUID>` for a single event or `gcal:<iCalUID>:<originalStartTime>` for one recurring occurrence. Calendar sync writes up to 50 eligible workspace user IDs to `attendeeUserIds` (Helix `attendee_user_ids`). A private Meeting repeats that list in `members` scope (`scope_user_ids`). A shared Meeting has `org` scope and keeps its attendee list. Put the title in `label`, the event time in `occurredAt`, and the title, time, and attendee names in searchable `body`. Omit the names when the organizer hides the guest list. See [Google Calendar meeting source](./meeting-source.md).
- **Document:** Use `canonical.type` for the source and `canonical.value` for the source id. Use the title as the searchable `label` and text as searchable `body`. Garden uploads use their existing canonical key as the source id and their existing Brain file route for the link. Do not add a URL field in C2. See [Google Drive meeting notes](./meeting-notes.md) for the attached-notes Document mapping. Uploads do not use the chat `document` table.
- **Decision:** Use the decision statement as the searchable title and supporting text as the searchable body. Create the item only after approval. Set `origin.actor` and `origin.at` to the approver and approval time.

`AUTHORED_BY` links a Document to a person. `ABOUT` links a meeting or decision to a project. Do not link either edge to a section. `HAS_SECTION` links a Document parent to its sections. The C3 names `MEMBER_OF`, `ASSIGNED_TO`, `BELONGS_TO`, `SUBTASK_OF`, `PART_OF`, `FOLLOWS_FROM`, `MIRRORS`, `ATTENDED_BY`, `HAS_NOTES`, `AUTHORED_BY`, `ABOUT`, `DECIDED_IN`, and `DECIDED_BY` describe links, not item fields.

### Drive notes Documents

Live Gemini notes use Note storage, `canonical.type = gdrive` and `canonical.value = gdrive:<fileId>`. Their label is the Drive name and their body is the exported text, with emails removed and line breaks retained. The reading member is the Human origin actor. A Meeting links to these Documents through `linkItems` with `HAS_NOTES`.

Their `members` scope is limited to the Meeting’s attendees, or to the intersection of attendee lists when several Meetings use one file. It can stay narrower, for example while a Meeting update is pending or when a wider audience would exceed the Helix request limit. See [saving and access](./meeting-notes.md#saving-and-access). New Documents start as empty, single-member placeholders before revision-guarded content saves. Live notes reconciliation and source deletion match canonical type `gdrive`.

An approved decision can exist before its snapshot. Publication adds a second `HAS_NOTES` link from each covered Meeting still attached to the file to the file’s workspace snapshot. This Document uses Note storage, canonical type `gdrive_approved`, key `gdrive:<fileId>#approved` and `org` scope. The distinct key keeps `addItem` from overwriting the live Document. The distinct canonical type excludes the snapshot from live notes reconciliation. Its label, body and `occurredAt` come from the approved Drive version. Its Human origin records the approver and decision time.

## Core relationships

`packages/brain/src/domain/relationships.ts` defines the 13 Garden-owned relationships, their source and target types, and their origin classes. Garden services that sync database records, ingest meetings, or save approved content own those writes. C3 defines the rules and read paths. It does not write these links.

`linkItems` checks the endpoint types before it writes a listed relationship. For other names, it rejects the write only when the endpoint type pair matches a listed pair in either direction. For example, an unlisted name between a project and a task is rejected because `PART_OF` covers that pair. An unlisted name between two documents remains allowed. `HAS_SECTION`, `MENTIONS`, and `SAME_AS` keep their current behavior. If an item has no core type, the service allows an unlisted name.

Server code uses `unlinkItems` to remove the edge that matches the source, target, and label in a workspace. Both nodes and all other links remain intact. A retry returns `removed: false` once the edge is gone. Removal skips type validation, and agent tools have no access to this operation.

Agent tools cannot write the 13 listed names. They can write an unlisted name when the endpoint type pair is not covered, or when one endpoint has no core type. `brain_neighborhood` can return one exact relationship name in one direction. It applies the same tenant and scope filters as the regular neighborhood read. Each returned item body is capped at 4,000 characters per call; `bodyOffset` selects the starting character, and the page reports `bodyOffset`, `bodyLength`, and `nextBodyOffset` when a longer document needs another read.

Future custom types can use a registry entry with a namespaced id, version, field schema, owner, and validation rules. C2 does not add that registry.

## What the user sees

There is no new user-facing type editor. Existing Brain notes and sections without a type remain readable. Agents can add notes, search Brain items, create allowed free-text links, and read one relationship in one direction. They cannot set or change an item's type or write a core relationship name.

## Where it lives

The type lives in `packages/brain/src/domain/items.ts`. The relationship list lives beside it in `packages/brain/src/domain/relationships.ts`. `packages/brain/src/services/Brain.ts` reads and writes types and links. File parents get the Document type in `apps/web/src/lib/server/brain-file-ingestion.ts` and `packages/brain/src/services/PageIndex.ts`. The standalone backfill is `scripts/backfill-brain-document-type.mjs`. Reserved Note key prefixes live in `packages/brain/src/domain/keys.ts`.

## Data and permissions

Garden code validates types on write. Only a `task` can carry task fields, and only a `meeting` can carry `attendeeUserIds`. Reads ignore unknown type values and malformed type-specific fields. Agent tools and `updateItemMetadata` cannot set the type. Only the publisher sets `decision` for [approved proposals](./brain-write-approval.md). Indexing writes extracted body, summary, index status, index error, embedding, and indexed state on the source file. It fills the summary from the extracted title only when the stored summary is absent at the indexing write. It preserves a summary changed while extraction or embedding runs. It leaves the source file's type, task fields, kind, label, scope, and origin to their write paths. Section items come from extracted chunks and inherit the source item's scope and origin. A file scope update changes all linked sections in the same write. Indexing checks the source scope when it saves and links sections. If the scope changed during extraction or embedding, the indexing write fails and can be retried with the current scope. The backfill selects every Brain node with the File storage label, whatever its `kind`, and changes only its `type` property. It supports dry-run and apply modes. Run it on garden-dev first, then production.

Team-scoped items follow the Team issue rule in `packages/db/src/team-issue-visibility.ts`. `loadBrainViewerTeamIds` in `packages/db/src/brain-viewer.ts` gives workspace owners and admins every Team in the workspace, gives other members the Teams they belong to, and gives a user without a workspace `member` row no Teams. Chat runs, automation runs, and their write-back read the Brain with the run owner's Teams. This covers search, neighborhood reads, the visibility check before an agent links or annotates an item, per-turn Brain injection, and the write-back duplicate search. Issue runs read with the org audience, so they see no user or Team items. File reads (`brain_read_file` and Decide analysis) still pass no Teams, because no Team-scoped files exist.

Garden reserves six Note key prefixes: `user:`, `team:`, `task:`, `project:`, `gdrive:` and `c6:`. Garden rejects a Note write that uses one of these prefixes with a canonical type outside that prefix’s owners. The first four belong to database sync and each matches one same-named type. `gdrive:` belongs to attached Gemini notes (`gdrive`) and their published approval snapshots (`gdrive_approved`). `c6:` belongs to connector-sync copies. The rule covers Notes only, because File and Section keys live under other storage labels.

`deleteItemByKey` deletes every Note in one workspace whose canonical value matches. It removes each Note's incoming and outgoing links, returns how many it deleted, and returns 0 when nothing matches, so a retry is safe. It never touches Files, Sections, or another workspace. It relies on Helix v0.0.21, where a Note without a vector can be dropped while the Brain indexes exist.

## How to verify it

Set `HELIX_URL` and `HELIX_API_KEY` for Garden-dev in the shell. Run the dry-run and review its counts before you apply:

```sh
node scripts/backfill-brain-document-type.mjs --dry-run
node scripts/backfill-brain-document-type.mjs --apply
```

After the Garden-dev apply completes, set the production Helix values. Run the same dry-run and apply commands in that shell. The dry-run prints aggregate counts only. Run `pnpm verify:docs` to check this page.

## Gaps and follow-up

- Type-filtered search can use SDK 4.1.0 `textSearchWith`. It runs on Helix v0.0.21, locally and in the deployed Brain. Deployed Notes have no `type` yet, so filtering by type needs a backfill first. Track this as separate work.
- Native thin-copy sync is specified in #528. `deleteItemByKey` and the reserved prefixes are its first part. C6 copies chosen Drive Docs and Word files under `c6:` keys. Full Google Drive sync and approved decision extraction remain separate work. Attached Gemini notes are the narrow Drive source described above.
