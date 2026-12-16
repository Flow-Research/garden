Rules for `packages/agent-runtime`. Shared rules live in the root `AGENTS.md`; these add to them.

Cloudflare Agents SDK / MCP storage:

- Don't monkey-patch SDK manager methods (`MCPClientManager.restoreConnectionsFromStorage`, etc.). The SDK methods reference `this.sql`/`this.storage` — destructuring or reassigning them silently breaks `this` binding and the failure surfaces deep inside an alarm dispatch with `Cannot read properties of undefined (reading 'sql')`.
- Operate on data we own via `ctx.storage.sql` directly when you need to influence what the SDK restores from `cf_agents_mcp_servers`. Tables created by the SDK base `Agent` constructor (`_ensureSchema`) are available right after `super(ctx, env)` returns, so a synchronous prune in the subclass constructor runs before the SDK's wrapped `onStart` calls `restoreConnectionsFromStorage`.
- The SDK auto-restores every row in `cf_agents_mcp_servers` on wake. For garden connectors the only valid `server_url` is `rpc:<connectorId>` — never persist HTTP MCP URLs there.
- One-time data migrations live as a one-shot script (or a manual cleanup), then get deleted. Don't leave migration logic running on every cold start "just in case" — that's how silent bugs accumulate (we just removed `enforceRpcOnlyMcpConnectorRestore` for exactly this reason).
- Sub-agent (facet) lifecycle: `_cf_initAsFacet` calls `__unsafe_ensureInitialized` which calls the SDK-wrapped `onStart`, which (1) runs `restoreConnectionsFromStorage` then (2) runs the user's `onStart`. The user's `onStart` is too late to influence restore — do that work in the constructor.
