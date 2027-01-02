# Garden compatibility seams

The retained packages originate from Executor v1.5.40 commit
`b029643641832ef5f9b0d4ff263d96e1a5b2739c`. Garden applies only these
documented compatibility changes:

1. Unpublished workspace sources import the published v1.5.40 SDK and
   execution packages through their `/core` entrypoints. Published package
   roots expose Promise APIs, while these sources require Effect APIs. Direct
   imports avoid runtime re-export interop failures in Workers and Vitest.
2. `packages/plugins/toolkits/src/server.ts` omits the optional Executor HTTP
   API group and handlers. Garden uses the plugin's SDK storage, extension, and
   policy provider directly and does not ship `@executor-js/api`. Its local
   `ToolkitError` is kept beside that implementation, so the now-unreachable
   HTTP API schema module is not retained.
3. `packages/hosts/cloudflare/src/mcp/agent-session-durable-object.ts` passes
   persisted session metadata directly to the Garden-supplied MCP builder and
   removes the two `@executor-js/api/server` context tags. The builder receives
   the same organization slug and web origin in `SessionMeta`. Cloudflare host
   files import the exact MCP `seams` subpath instead of the package root; this
   avoids loading Executor's generic HTTP envelope, which Garden does not use.
4. The encrypted-secrets entry point omits the exported SQLite repartition
   repair. Garden never ran the pre-fix self-host provider, and the plugin does
   not register that separately exported migration, so retaining it would add
   unreachable boot-repair code to a greenfield D1 deployment.
5. The workspace pins Effect and its companion packages to
   `4.0.0-rc.111` (the pnpm catalog and root overrides must agree). Vite
   dedupes `effect`, and pnpm overrides Executor v1.5.40's beta.59 peer pins
   so the Garden Worker has one Effect runtime.
6. The exact upstream OpenAPI, MCP, and GraphQL preset catalogs are retained
   because v1.5.40's published package exports omit their source-declared
   `/presets` subpaths. The OpenAPI catalog's relative `SpecOverrides` type
   import points at the published plugin `/core` surface, so no additional
   implementation source is copied.
7. The encrypted-secrets provider normalizes `randomBytes` and GCM auth-tag
   results through `Buffer.from` before base64 encoding. Cloudflare Workers
   Types v5 models these Node-compatible values as `Uint8Array`, whose native
   `toString` has no encoding parameter; the byte output is unchanged.
8. The published SDK patch at `patches/@executor-js__sdk@1.5.40.patch`
   suppresses regional callback-domain rebinding only when the saved OAuth
   client's resource is exactly `https://workstream.flowresearch.tech/mcp`.
   Workstream authorization codes and PKCE verifiers must reach the configured
   issuer token endpoint, and refresh must retain that endpoint. Other
   resources keep the SDK's regional-provider behavior.
9. The same SDK patch appends `/.well-known/openid-configuration` after a
   path-bearing issuer, as required by [OpenID Connect Discovery section 4.1](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderConfig).
   OAuth metadata discovery retains [RFC 8414 section 3](https://www.rfc-editor.org/rfc/rfc8414.html#section-3),
   which inserts its well-known path before the issuer path. Garden's Workstream
   installation requires successful OAuth discovery and reports unavailability
   without offering a manual token template or registering an integration.

10. The SDK's MCP template has no caller-specific scope option. For the exact
    Flow issuer and Workstream resource, a dedicated `garden-` authorization-code
    client additionally requests `offline_access`. Other clients and providers
    keep discovered scopes unchanged. The issuer bounds the retained grant.
11. SDK connection projection prioritizes its durable reauthorization marker over
    later catalogue health observations. For Workstream, `performTokenRefresh`
    routes the exact pre-cutover Keycloak realm binding
    (`https://identity.flowresearch.tech/realms/flow/protocol/openid-connect/token`
    with a `garden-` client ID) to `https://identity.flowresearch.tech/v1/tokens/exchange`
    so valid existing grants self-heal without forcing Reconnect, while refusing
    any other unexpected token endpoint by marking the grant expired
    (`markRefreshGrantDead`). Workstream `complete()` callbacks refuse any
    token endpoint other than `https://identity.flowresearch.tech/v1/tokens/exchange`,
    delete the stale OAuth session, and return `OAuthCompleteError` with
    `restartRequired: true` so pre-deployment authorizations finishing after
    deployment never save a Keycloak token. Removing a Workstream connection
    revokes its refresh credential at the pinned issuer before deleting
    connection state (accepting either the current or exact pre-cutover
    Workstream token-endpoint binding for disconnect only); provider failure or
    a missing issuer binding retains the connection. `createClient` updates an
    existing `(owner, subject, slug)` row in place and on a concurrent insert
    conflict succeeds only when the winning row has identical client ID,
    endpoints, grant, resource, and secret binding (never overwriting another
    connector's distinct `client_id`), avoiding transient missing-client or
    unique-constraint races when multiple members start OAuth concurrently.
    Revocation uses Worker-supported manual redirect handling; the hosted fetch
    guard honors that mode from request initialization or a `Request` (explicit
    initialization takes precedence), so a redirect is refused without
    forwarding the refresh credential. Mint, reconnect, and refresh prepare
    ciphertext through the existing encrypted provider and publish new
    credential IDs with the connection in one D1 batch. The batch matches the
    exact previous credential IDs and removes the obsolete ciphertext. The
    request-scoped Executor and hibernatable MCP session both receive this D1
    capability. Disconnect batches credential and catalogue deletion after
    issuer revocation. A database rollback retains local custody for retry. A
    competing grant change leaves the current connection intact.

12. `packages/hosts/mcp/src/tool-server.ts` no longer registers the
    model-controlled `resume` tool in `elicitation_mode=model`. Every non-native
    connection exposes only the browser-approval `resume` tool, so a model
    cannot accept its own local pause with `action`/`content`. The shell-owned
    `execute-action-resume` path is unchanged.

13. `packages/hosts/mcp/src/tool-server.ts` accepts `browserApprovalAvailable`
    (default true). When false, `resume` does not wait on the browser approval
    store and returns an error result with status `user_approval_unavailable`
    instead of an approval URL, because no page can record the decision. Garden
    passes false until it serves the `/resume/:executionId` page and decision
    handler (see [known gaps](../../docs/reference/known-gaps.md)).

14. The same file settles a pause it cannot collect a decision for. With
    `browserApprovalAvailable` false, `execute`, `execute-action`, and `resume`
    decline the paused execution through the resume lifecycle before returning
    `user_approval_unavailable`. The pause no longer waits for the approval
    lease to time out, and the declined action never runs. The result names the
    declined tools and carries what the script returned after the decline,
    because its other calls may have run. It is an error only when the script
    failed or returned nothing.

15. The same file accepts `provideExecuteContext`, which wraps one `execute`
    call with host context read from its MCP request `_meta`. The engine is
    shared by a session, so this is how Garden authorizes each call separately
    (`apps/web/src/lib/server/executor-engine/call-authority.ts`). Hosts that
    leave it unset are unaffected.

Garden aliases only the exact retained entrypoints. The generic MCP serving
envelope and in-memory session host, its browser-approval store, and Executor's
duplicate Cloudflare R2 adapter are not reachable from Garden's Worker and are
therefore omitted.

`apps/web/tsconfig.executor.json` compiles every retained production source
file against these seams. Any future source change must be recorded here.
