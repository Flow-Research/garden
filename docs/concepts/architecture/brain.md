---
title: Brain keeps HelixDB private behind a gateway and Garden's server
description: How Garden's Brain reaches HelixDB through an authenticated Caddy gateway, and why workspace isolation lives in Garden's server code rather than the gateway.
status: current
owner: '@Flow-Research/security'
last_reviewed: 2026-12-06
---

Brain is Garden's graph and vector memory. It stores workspace knowledge in HelixDB. HelixDB accepts query payloads that the caller builds, so whoever can reach it can read or write any record. The whole design follows from that fact: HelixDB is never public, and only Garden's server builds queries.

## Three hops, one public

A Brain call takes this path:

```text
Garden Worker (packages/brain)
    |
    | Authorization: Bearer <HELIX_API_KEY>
    v
Caddy gateway (public, port 3000)
    |
    | private Docker network
    v
HelixDB (private, port 8080)
```

The stack is defined in `compose.brain.yaml` at the repository root. Coolify runs it today, but any Docker Compose host works if it provides domain routing, TLS, and secret storage.

## Each component has one job

The components split the work like this:

- **Garden's server** holds the Brain credentials. It authenticates users, picks the active workspace, and builds every Helix query. `HelixClient` in `packages/brain/src/services/HelixClient.ts` sends each query as `POST <HELIX_URL>/v2/query` with a 30 second deadline.
- **The Caddy gateway** is the only public entry. It answers `/healthz` without auth, checks the bearer secret on every other path, removes the `Authorization` header, and forwards the request to `helix:8080`. It returns 401 for anything else.
- **HelixDB** stores the graph and vectors and runs queries. It has no public domain and no host port. Its data sits in the `helix-data` Docker volume.
- **Docker Compose** puts both services on one private network and gives HelixDB the host name `helix`.
- **Coolify** handles deploys, environment variables, volumes, logs, the public domain, and TLS. It does not do Brain authentication. Caddy does.

## The secret proves Garden, not the user

The shared bearer secret proves that a request came from Garden's server. It says nothing about which user, agent, or automation run made the call, and the gateway does not check that. Users sign in to Garden. Agents and automations run inside Garden's trusted server code. JWT, JWKS, and OIDC are not needed for this server-to-server link. If outside systems ever need direct Brain access, the gateway would need identity-aware auth.

The secret is server-only. It never reaches browsers, client bundles, logs, or API responses. The browser never calls the Brain API directly. Browser requests go through Garden routes such as `apps/web/src/routes/api/brain/`.

## Workspace isolation lives in packages/brain

Because the gateway only checks the secret, Garden's server must enforce workspace isolation itself. The gateway deliberately does not parse or change queries.

That job belongs to `packages/brain`. The `Brain` service in `packages/brain/src/services/Brain.ts` builds the queries and stamps each record with its `workspace_id`. `packages/brain/src/domain/scope.ts` defines four scopes inside a workspace (`org`, `team`, `user`, and `members`). `canViewScope` decides whether a viewer may see a record.

Helix stores the `members` scope as `scope_kind = 'members'` with a `scope_user_ids` string array of 1–50 non-empty user IDs, generous for a meeting invite ([C7](https://github.com/Flow-Research/garden/issues/512)). The `membersScope` constructor deduplicates and sorts the IDs before write validation. Only viewers whose user ID appears in the array can see the item.

Helix ranks search candidates before Garden checks visibility, so restricted items can occupy ranked result slots for viewers who cannot see them.

The rules this layer follows:

- Garden code builds every Helix query. Browsers cannot submit Helix query JSON.
- Every read and write carries the workspace id.
- One workspace cannot read or change another workspace's records.
- Agents and automations use typed Brain operations, not raw queries.

## Semantic item types

Brain stores a semantic `type` beside the free-text `kind`. The core values are `person`, `team`, `project`, `task`, `meeting`, `document`, and `decision`. The `file`, `section`, and `note` labels still identify Helix storage classes. They are separate from both fields.

Garden validates `type` when it writes an item. A missing or unknown value on a read becomes no type, so old or malformed values do not make item reads fail. Agent notes stay untyped. Agent tools, write-back approval, and metadata updates cannot set the field.

Uploaded file parents carry `type=document`. Their section children stay untyped and remain attached with `HAS_SECTION`. The manual backfill changes only `type` for every item under the File storage label, whatever its `kind`. It has dry-run and apply modes. Run it on garden-dev before production.

The C2 field mapping and open implementation choices are in [Brain item types](../features/brain-item-types.md). A type-filtered search is not enabled yet. Helix search must filter its candidate set before ranking text results.

![Brain flow](../../diagrams/brain-flow.drawio.svg)

Files, finished runs and personal calendars add knowledge to the Brain. Write-back rules send uncertain or personal claims to a member for review. The [meeting source](../features/meeting-source.md) stores Meeting titles, times and attendee names as keyword-searchable metadata with an attendee-only scope. Agents read back what their workspace and scope allow.

## When a run is written back

A finished issue or automation run adds what it learned to the Brain in a step of its own `RunWorkflow`. The step, `brain-write-back`, runs after the turn that ends the run and before the Workflow reports the run complete. It calls `AgentDO.writeBackRun`, which reads the run's status, workspace, owner and summary again from the run facet. It skips runs with no workspace or an empty summary, and runs whose status is not `succeeded` or `blocked` (issues) or `completed` (automations). Otherwise it starts the one-shot write-back facet and waits for its turn to finish.

Workflow owns the retries. A failed write-back is tried again with the same retry policy as a turn. A write-back that succeeded is replayed from the step cache and does not run again. A write-back that still fails after its retries is logged as `run_workflow.brain_write_back_failed`, and the run keeps its status.

The run's ledger row is final before this step starts. The facet writes `succeeded` or `completed` during the run's last turn, so the board shows a run as finished while its write-back may still be running. Read the Brain after the Workflow instance completes, not after the run row changes. [Known gaps](../../reference/known-gaps.md) tracks the visible half of this.

## Storage is local for now

HelixDB stores data in the `helix-data` volume through `HELIX_DATA_DIR`. HelixDB can use S3-compatible storage such as R2 instead, but not both at once. Switching does not copy existing data. The [deploy Brain guide](../../guides/operate/deploy-brain.md) has the steps.

## Run authority and repeated write-back

`brain-run-authority.ts` validates the originating issue or automation run and reads its current permissions. The shared run lifecycle remains in `RunSubAgentBase`. Automatic injection checks current retained-origin grants again after MCP preparation. Tool-completion observation captures content immediately after its authority check, before further I/O. The base checks originating identity before execution, completion, failure and cancellation RPCs can change a run. Each run facet supplies that identity check and checks Brain access through preparation and summary hooks. The parent passes the exact origin object to a separate write-back facet. That facet checks the origin again before it uses the summary. Each later write-back tool-context check also validates the origin's retained provenance. The existing context checks run before deduplication and before persistence. A grant removal between those operations therefore blocks both the review proposal and direct-write paths.

An output-authority check before issue preparation must not create configuration that contains only grant provenance. Preparation owns the first organization-audience stamp. A failure before preparation leaves the empty facet available for a later run.

Write-back uses a stable operation key and a scope-aware claim hash. Database indexes prevent duplicate operations and duplicate claims within a workspace. A repeated delivery can return the existing result. Brain node creation also uses a stable canonical identity, so a repeated request does not create another node after an uncertain response.

Claim hashes and duplicate checks remove surrounding whitespace only. They preserve case and internal spacing because a path, identifier or literal can depend on them.

Semantic duplicate checks compare the stored body when it exists. They use the summary, then the label, only when the body is absent. A matching label or summary cannot override different body content.

The migration preserves existing proposal rows and review fields. It stops when legacy hashes are ambiguous. An operator must review those rows before the migration can continue. Migration completion is not evidence of a live deployment.

The operation-key migration is `0069_brain_write_operation_identity`, after the invitation-Team and Team-agent-policy migrations. Its snapshot is generated from the current schema. The retained-data guard and backfill preserve the earlier proposal migration's behavior; applied migrations are unchanged. Existing writers that omit `operation_key` cannot run after this migration. A deployment needs a retained-target preflight and a compatible application/schema rollback plan.

The run facets enforce current retained-context authority before outward tools, step and tool observations, and final product output. The shared base owns the final observation gate and state discard. Other base consumers retain the default observation behavior. The model tracing adapter uses content privacy for issue and automation runs; chat keeps its existing behavior. An in-flight provider request cannot be recalled by a later grant removal.

The base checks failure authority before it copies SDK errors into product records, Workflow events or RPC errors. The generation client applies a fixed metadata list through PostHog's supported `before_send` option and disables exception autocapture. The SDK privacy flag alone does not remove error text. Write-back failure messages also omit raw model error text.
