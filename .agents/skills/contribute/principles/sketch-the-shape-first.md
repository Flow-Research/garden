# Sketch the shape first

Pstack skill: `pstack:architect`.

## What it checks

For cross-cutting or structural work, you write down the types, function signatures, and module boundaries before you write the logic. Compare at least two different shapes. Then keep the one with the smaller public surface that still hides the complexity.

## When to apply it

New modules, new tables, changes that cross package boundaries, and any change where two designs both look viable. In Garden these changes also need the maintainer's decision before you implement them (root `CLAUDE.md`, "Session rules").

## Example that passes

`packages/connectors/src/registry.ts:18` defines one `connectorRegistry` array. Every connector is listed there, and callers read connectors from the registry instead of importing each connector one by one. The shape was chosen once, and adding a connector means adding one entry.

## Example that fails

`packages/db/src/schema/audit.ts:96-97` stores `event_type` as free `text` and `payload` as untyped `jsonb`. No registry says which event types exist or what each payload contains. Issue #580 calls this out as the reason the table can't grow into the workspace event stream as it is.
