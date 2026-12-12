# C3: Core relationships in the Garden Brain

## Why

The Brain now stores seven semantic item types. Its relationship names remain free text. Agents can invent a new name for the same relationship on each run. The current neighborhood read returns every nearby edge in both directions, so callers cannot ask for one relationship.

C3 gives Garden one relationship list, checks relationship writes against item types, stops agents from writing Garden-owned names, and lets an agent request one relationship in one direction. C3 does not create these relationships. It does not change existing edges or add fields to edges.

## What is true today

- `packages/brain/src/domain/items.ts:13-22` defines the seven `BrainItemType` values.
- `packages/brain/src/helix/constants.ts:40-44` defines `HAS_SECTION`, `MENTIONS`, and `SAME_AS`. These are storage or system edges, not the C3 relationship list.
- `packages/brain/src/services/Brain.ts:925-992` implements `linkItems`. It rejects blank names, checks both endpoints in the caller's tenant, and writes an idempotent edge with the existing actor and time in `origin`. It does not read either endpoint's type or restrict the edge name.
- `packages/brain/tests/brain-graph.test.ts:565-607` checks that `linkItems` accepts the three system names and an arbitrary name such as `CONTRADICTS`.
- `packages/brain/src/services/Brain.ts:1000-1110` implements `neighborhood`. It reads one or two hops with `bothE`, filters by tenant, then filters items by the viewer's scope. It caps the returned items and edges. It has no edge-name or direction filter.
- `packages/agent-runtime/src/agent-tools/brain.ts:160-185` accepts any non-blank `edge` for `brain_link`. Lines 567-579 pass that name to `linkItems` after checking that the agent can see both endpoints. Lines 722-734 tell agents to invent relationship labels and describe all neighborhood labels as free text.
- `packages/brain/src/index.ts:1-2` re-exports the item and scope domain modules. `packages/brain/package.json` maps `@garden/brain/domain` to `items.ts`.

The linked [Garden Item Model and Relationships tab](https://docs.google.com/document/d/1qnNuU7n8V6-jKXCAeU7yLcGg0peE0GVl9qJB2bOkOPw/edit?tab=t.58gf1ukavlzo) defines the names, directions, and writer classes below. The task brief and that tab agree with the code on the gaps above.

## Agreed relationship list

Names read from source to target. `Origin class` is metadata in the code list. It does not replace the stored edge `origin`, which continues to hold the actor and time.

| Name           | Source type         | Target type | Origin class |
| -------------- | ------------------- | ----------- | ------------ |
| `MEMBER_OF`    | person              | team        | garden       |
| `ASSIGNED_TO`  | task                | person      | garden       |
| `BELONGS_TO`   | task                | team        | garden       |
| `SUBTASK_OF`   | task                | task        | garden       |
| `PART_OF`      | task                | project     | garden       |
| `FOLLOWS_FROM` | task                | decision    | garden       |
| `DECIDED_IN`   | decision            | meeting     | garden       |
| `MIRRORS`      | task                | task        | garden       |
| `ATTENDED_BY`  | meeting             | person      | source       |
| `HAS_NOTES`    | meeting             | document    | source       |
| `AUTHORED_BY`  | document            | person      | source       |
| `ABOUT`        | meeting or decision | project     | content      |
| `DECIDED_BY`   | decision            | person      | content      |

`ABOUT` has two valid source types. The definition must represent both without duplicating the relationship name.

## What C3 builds

### 1. One relationship definition

Add `packages/brain/src/domain/relationships.ts` beside `items.ts`. Export one list that records each name, its accepted source type or types, its target type, and its origin class (`garden`, `source`, or `content`). Derive any lookup types or maps from that list. Do not keep a second manually maintained name list in the agent tool.

Export the definition through `packages/brain/src/index.ts` and add the `./domain/relationships` subpath in `packages/brain/package.json`. `packages/agent-runtime` can then import the same definition without maintaining another list.

### 2. Check every `linkItems` write

Keep the current tenant-scoped endpoint lookup and durable, idempotent write. Use a read batch followed by a guarded write batch. The installed Helix batch API has `varAsIf` conditions for empty or non-empty variables, but it has no condition that compares two returned item types with the relationship list. A read-then-write flow expresses that check clearly.

The read batch will:

1. Bind `from` and `to` with `g().n([nodeId(id)])`, filtered by `workspace_id`.
2. Bind `from_item` and `to_item` from those node variables and project `$id` and `type`.
3. Return both endpoint rows. Keep the existing not-found error when either tenant-scoped endpoint is absent.
4. Decode both types with the existing `BrainItemType` schema. Treat an absent or unrecognized type as untyped, as item decoding does today.

The service checks the edge name and endpoint types before it starts the write batch. The write batch will:

1. Re-select `from` and `to` by ID and tenant.
2. Add a type predicate to each selection that matches the type state from the read batch. Use `Predicate.eq(type, observedType)` for a core type. For an untyped endpoint, use `Predicate.not(Predicate.isIn(type, PropertyValue.stringArray(CORE_ITEM_TYPES)))`.
3. Build `already_targets` and `unlinked_to` from those guarded selections, then keep the existing `varAsIf('created', BatchCondition.varNotEmpty('unlinked_to'), ...addE...)` gate.
4. Return the unguarded endpoint lookups and guarded selections. If an endpoint exists but its type changed before the write, fail with a clear type-changed error and write no edge.

This adds one Helix round trip. A concurrent type change can cause a valid request to fail and require a retry. The guarded write prevents the service from creating an edge from a stale type check. The check rules are:

- A name in the C3 list requires both endpoint types to match that entry, even when one endpoint has no type.
- Keep the existing system edges `HAS_SECTION`, `MENTIONS`, and `SAME_AS` as explicit exceptions with their current behavior.
- For any other unlisted name, reject it only when the endpoint type pair matches a source-target pair in the C3 list, in either direction. A pair not covered by the list, such as `document -> document`, keeps free-text names.
- When either endpoint has no core type, allow an unlisted free-text name.
- Put the decision in two questions: Is the name listed? If not, does a listed name cover the pair in either direction? Reject only when the answer to the second question is yes.
- Do not change or migrate existing edges.

The check must preserve the existing not-found errors for missing or cross-tenant endpoints. It must not add fields to an edge or change the existing `origin` property.

### 3. Keep agents from writing C3 names

Update `brain_link` so it rejects every exact name in the C3 list before it calls `linkItems`. Keep `SAME_AS` available for its current soft-duplicate use. Keep the service's rules for unlisted names and the system-edge exceptions.

Update the `edge` field description in `brainLinkInputSchema` and the tool description that tells agents to invent labels. State that Garden code owns the C3 names. State that agents can use unlisted free-text labels when the endpoint pair is not covered by the C3 list, or when at least one endpoint has no core type. Change the field example from the reserved name `DECIDED_BY` to an unlisted name such as `REFERENCES`. Keep `SAME_AS` available for its current soft-duplicate use and preserve the other system-edge behavior.

Update the `brain_neighborhood` description when its input gains the one-name filter below.

### 4. Read one relationship in one direction

Add an optional exact edge-name filter and direction to `neighborhood` and `brain_neighborhood`. Keep the current one- or two-hop behavior when the filter is absent. When the filter is present, read one hop only and follow only the selected edge name in the selected direction. Keep the current item and edge limits.

Use `outgoing` when the selected item is the source. Use `incoming` when it is the target. For example, a project query for incoming `ABOUT` returns its meetings and decisions. A project query for incoming `PART_OF` returns its tasks.

Keep the existing neighborhood result shape, with the root item, matching linked items, and matching edges. Apply the same tenant and `visibleTo` checks that `neighborhood` applies today. Do not return an edge if either endpoint is outside the tenant or hidden from the viewer.

## Files for implementation

- `packages/brain/src/domain/relationships.ts`: canonical relationship list and derived types.
- `packages/brain/src/index.ts` and `packages/brain/package.json`: export the definition to consumers.
- `packages/brain/src/services/Brain.ts`: type checks in `linkItems` and one-name directional reads in `neighborhood`.
- `packages/agent-runtime/src/agent-tools/brain.ts`: reject C3 names in `brain_link`; add the optional name and direction inputs; update tool descriptions.
- `packages/brain/tests/brain-graph.test.ts`: write-rule and directional-read tests using the scripted Helix adapter.
- `packages/brain/tests/brain-relationships.test.ts`: canonical list, pair coverage, read-only query shape, and report grouping tests.
- `packages/agent-runtime/src/agent-tools/brain.test.ts`: agent rejection, allowed free-text cases, and tool input tests.
- `packages/brain/scripts/count-link-names.ts`: read-only edge-name count query and report script. The query uses `readBatch()` and `g().eWhere(SourcePredicate.hasKey('$label')).project(...)` to project `$label` and `origin`. The script keeps edges whose origin actor has `_tag: "Agent"`, groups by exact name, and flags names that match the 13 C3 names. Do not run it as part of implementation or tests. Samuel will run it against Garden-dev.
- `docs/concepts/features/brain-item-types.md`: record the relationship list rules and the new read behavior after implementation.
- `docs/diagrams/brain-flow.drawio.svg`: update the diagram and its checked-against commit in the same change. The diagram manifest watches `Brain.ts` and `agent-tools/brain.ts`.

Do not add a writer for any C3 relationship. The Brain sync, meeting source, meeting follow-up, and approval work own those writes in their separate tasks.

## Done when

- One exported definition contains all 13 agreed names, their endpoint types, and their origin classes.
- `ABOUT` accepts a meeting or a decision as its source. It rejects every other source type.
- A listed relationship with a missing or wrong endpoint type fails without creating an edge.
- An unlisted name fails when its endpoint type pair matches a listed pair in either direction, except for `HAS_SECTION`, `MENTIONS`, and `SAME_AS`.
- An unlisted name remains allowed when the endpoint type pair is not covered by the list, including `document -> document`.
- An unlisted name remains allowed when either endpoint has no core type.
- `brain_link` rejects every C3 name and returns a clear message. Its description no longer asks agents to invent names.
- A filtered neighborhood returns only the selected edge name in the requested direction. The unfiltered neighborhood still supports its current one- and two-hop reads.
- Tenant and scope tests show that the read returns no hidden item or edge.
- Existing edges remain unchanged. No migration or write-back path creates a C3 relationship.
- Local tests use local fixtures only. No command reads or writes Garden-dev or production Helix.

## How to test it

### Unit tests

Use the scripted Helix adapter in `packages/brain/tests/brain-graph.test.ts` to check:

- Every listed name accepts its allowed source and target types.
- Each name rejects a wrong source type, a wrong target type, and an untyped endpoint.
- `document -> document` allows an unlisted name.
- `person -> project` saves a free-text `WORKS_ON` link because no listed relationship covers this pair.
- `person -> team` rejects an unlisted `WORKS_WITH` link because `MEMBER_OF` covers this pair.
- `project -> task` rejects an unlisted name because `PART_OF` covers the reversed pair.
- An unlisted name passes when one endpoint has no core type and when a typed pair is not covered by the list.
- `HAS_SECTION`, `MENTIONS`, and `SAME_AS` keep their current behavior.
- The read batch returns both endpoint types. The guarded write batch creates no edge for a rejected pair or a type change between the read and write.
- Incoming and outgoing reads return only the chosen edge name and preserve tenant and scope filtering.

Use `packages/agent-runtime/src/agent-tools/brain.test.ts` to check that `brain_link` rejects every C3 name before calling `linkItems`, reports the validation message, and still passes allowed unlisted names to the service. Check the `brain_neighborhood` schema and output for both directions.

Run the focused suites:

```sh
pnpm --filter @garden/brain test -- tests/brain-graph.test.ts tests/brain-relationships.test.ts
pnpm --filter @garden/agent-runtime test -- src/agent-tools/brain.test.ts
```

### Local run

Use only local Docker services and a local Garden workspace. Start the local services with `pnpm offline:up`, run the database migration, and start `pnpm dev:offline` as described in the local verification guide. Create local typed fixtures for a project, tasks, people, and a meeting. Check a valid link, a rejected type pair, an untyped free-text link, and incoming and outgoing filtered reads. Do not set deployed Helix credentials or use a deployed Garden URL.

## Accepted design decisions

1. **Where should the definition live?** Use a new `relationships.ts` beside `items.ts`. This keeps item and relationship schemas separate while keeping both in the domain package. Export one list and derive lookup types from it.
2. **Should the read be a new service method or a filter on `neighborhood`?** Add an optional name-and-direction filter to `neighborhood`. It reuses the existing tenant, viewer, limit, and result handling. The filtered mode is one hop; the existing unfiltered mode keeps its current behavior.
3. **What should a failed write return?** Use the current `HelixError` path with a specific message. For example, `MEMBER_OF requires person -> team; got task -> project.` The existing tool outcome returns `{ ok: false, error: 'brain_link_failed', message }`. The agent-only reserved-name check returns a `BrainToolInputError` before the service call, with a clear message that Garden owns the name.
4. **Should the agent tool add a separate rule for unlisted labels between typed items?** No. `brain_link` rejects the 13 listed names. The service rejects other names only for a covered type pair, in either direction. Other pairs and pairs with an untyped endpoint keep free-text names. `HAS_SECTION`, `MENTIONS`, and `SAME_AS` keep their current behavior.
5. **How should we count existing agent-created links?** Use the read-only edge scan and script described above. Do not update existing links. Do not run the script during implementation or tests. Samuel can set `HELIX_URL` and `HELIX_API_KEY` for Garden-dev and run `node --experimental-strip-types packages/brain/scripts/count-link-names.ts` himself.
6. **Does `MIRRORS` target type `task`?** Yes. The outside task is represented as a task item, so `MIRRORS` is `task -> task`.
7. **Which names can the read filter accept?** Accept any non-blank exact edge name. This keeps reads available for existing free-text links. Use exact case to match stored edge labels. `HAS_SECTION`, `MENTIONS`, and `SAME_AS` remain queryable.
8. **What does a filtered neighborhood return?** Require both the edge name and `incoming` or `outgoing`. Return the existing result shape, including the root item and its matching linked items. Reject a depth of two when the filter is set, because the filter describes one hop.
9. **How should the service handle outer whitespace in an edge name?** Trim it before lookup and before writing, but preserve case. The agent schema already trims input. The service applies the same rule so a padded name cannot bypass the reserved-name check.
