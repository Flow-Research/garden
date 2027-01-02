---
title: Dependency security baseline
description: Patched dependency families, callback preservation, and required compatibility evidence.
status: proposal
owner: "@Umoren"
last_reviewed: 2027-01-02
---

## Scope

The security baseline covers authentication, server functions, document parsers, transports, build tools and eval tooling.
It includes TanStack Start and its declared Router family, Better Auth, Seroval, proxy-addr, and shell-quote.
The selected Start release declares the Router and server-core versions. These versions must remain coherent.
An audit result does not establish application compatibility or deployment acceptance.

## Parser and transport compatibility

The next dependency unit retains the reviewed version branches.
The declared Node minimum is `22.19.0`, which the installed Undici 8 branch already requires.
The setup check `pnpm doctor` and the setup pages use the same minimum.
Local checks use Node `22.22.2`.

| Dependency        | Selected version |
| ----------------- | ---------------- |
| `@fastify/busboy` | `3.2.7`          |
| `@xmldom/xmldom`  | `0.8.15`         |
| `body-parser`     | `2.4.0`          |
| `cron-parser`     | `5.10.1`         |
| `fast-uri`        | `3.1.9`          |
| `js-yaml`         | `4.3.3`          |
| `mammoth`         | `1.12.3`         |
| `parse5`          | `8.1.1`          |
| `qs`              | `6.16.2`         |
| `smol-toml`       | `1.9.1`          |
| `undici` major 7  | `7.30.1`         |
| `undici` major 8  | `8.12.2`         |

The web app and automation runtime share `cron-parser` for schedule validation and execution.
Document projection and both HTML utilities (`hast-util-from-html` and `hast-util-raw`) resolve the same version of `parse5`.

`body-parser@2.4.0` declares `qs@^6.16.1` and Express declares `qs@^6.14.0`.
One override gives both owners `qs@6.16.2`.
A test checks that the installed query parser is in the range that body-parser declares.
The package manager generates the dependency lock with lifecycle scripts disabled.

The compatibility tests use the actual Executor OpenAPI importer, wrangler's `smol-toml` owner, AJV, Express body parser, multipart parser, and both Node transports.
TOML is a configuration file format.
The wrangler TOML owner parses a valid document and refuses incomplete input. That result does not establish a deployed application.
The Executor OpenAPI importer reads YAML with the JSON schema of `js-yaml`, so it reads a merge key as plain data.
The empty-merge input therefore adds no merge work in the importer. The default `js-yaml` loader refuses that input.
DOCX is a Word document format.
The agent-runtime and brain document tests give Mammoth valid and malformed Word XML in a small archive.
The malformed inputs have a repeated attribute, content after an end-tag name, unterminated attribute values, or an unclosed processing instruction or CDATA section.
Each malformed input returns the typed import or extraction error.

Every DOCX read in Garden parses Word XML with Mammoth and `@xmldom/xmldom` 0.8.15.
This covers the agent-runtime offline import, upload outline, and text extraction, and brain extraction.
xmldom 0.8 recovers from a malformed tag by moving one character forward and parsing again.
Crafted XML therefore made the parser do quadratic work. About 48 KB held a Worker for 16 seconds.
Two [dependency patches](../../../patches/README.md) bound this work in the parser that every path shares.
Mammoth stops at the first parser diagnostic. It previously rejected such a part only after the parse finished.
xmldom reports an unclosed processing instruction or CDATA section, and its text-node merge is linear.
Documents that parse without a diagnostic convert exactly as before.
xmldom 0.9 is linear on these inputs, but Mammoth 1.12 declares `^0.8.6` and calls `parseFromString` without the MIME type that 0.9 requires.
A timeout cannot stop this synchronous parse, and a size limit alone does not help because the crafted inputs are small.
Regression tests run five crafted inputs through each DOCX path and require each import to finish within one second.
The unpatched parser takes 5 to 25 seconds on each input.
The parser transport test loads Mammoth's own xmldom and checks each patched path directly.
It checks the first diagnostic, the two unclosed constructs, and the number of child index writes during `normalize()`.
For 2,000 and 16,000 text runs, the patched parser writes each surviving child index once.

The HTTP fixtures bind only to loopback addresses and use synthetic header values.
TLS encrypts a network connection.
The fixtures test redirect credential separation, transport errors, WebSocket subprotocol refusal, and explicit TLS trust.
They also test a server that sends an unrequested WebSocket subprotocol, a response with too many content encodings, and a cross-origin redirect with a shared cache.
The body-parser fixture sends compressed JSON with bytes after the compressed frame. The server returns status 400 and continues to serve requests.
The multipart fixture uses a 252-byte boundary and part headers named `__proto__` and `constructor`.
The URI fixture checks normalization and refuses a port that is not a number.
The TLS fixture requires OpenSSL and creates a temporary self-signed certificate for the local listener.
Cleanup removes its temporary files and closes its owned connections.
These tests cover local Node owners. Deployed Worker behavior retains its separate requirements.

## Build tools and same-branch packages

The third dependency unit keeps each package in the version branch that its parent declares.
An override is a root `package.json` rule that makes pnpm install an exact version.

| Dependency                 | Selected version | Parent that installs it                         |
| -------------------------- | ---------------- | ----------------------------------------------- |
| `brace-expansion` major 2  | `2.1.8`          | Archive directory reader through `minimatch@5` |
| `brace-expansion` major 5  | `5.1.6`          | TypeORM and the archive utilities through `minimatch@11` |
| `isomorphic-git`           | `1.38.10`        | `@cloudflare/shell`                             |
| `browserslist`             | `4.28.7`         | Babel                                           |
| `nanoid` major 3           | `3.3.18`         | PostCSS                                         |
| `source-map-js`            | `1.2.2`          | PostCSS                                         |
| `postcss`                  | `8.5.26`         | Vite                                            |
| `semver` major 6           | `6.3.2`          | Babel                                           |
| `semver` major 7           | `7.8.6`          | Sharp and Executor                              |
| `vite`                     | `8.2.6`          | `@garden/web` and Vitest                        |
| `launch-editor`            | `2.14.2`         | TanStack devtools                               |
| `sharp`                    | `0.35.5`         | Miniflare, the embedding library, root scripts  |

The `brace-expansion` versions are the newest release of each branch.
The first patched releases still have an open moderate advisory.
All workspace packages now use one Vite version. The web build moved from Vite `8.0.16` to `8.2.6`, which uses Rolldown `1.2`.
Vite `8.2.6` declares `postcss@^8.5.26`, so the PostCSS override moved from `8.5.23` to `8.5.26`.
Vite `8.2.6` reads path aliases only from the TypeScript project that includes the importing file.
The root `apps/web/tsconfig.json` now references `apps/web/tsconfig.test.json`, so web test files keep the `@/` aliases. The typecheck commands are unchanged.
One Sharp version replaces the two earlier versions. Both Miniflare versions declare Sharp `0.35.2`, so `0.35.5` is in their branch.
The embedding library `@xenova/transformers` declares Sharp `^0.32.0`. Sharp was already outside that range. A test reads and resizes an image through that library.
Vite 8.2.6 addresses [remote code execution on network-exposed development servers](https://github.com/advisories/GHSA-p4f5-76q4-ffq7).
Both semver branches fix [excessive work when parsing ranges](https://github.com/advisories/GHSA-rfgr-cjwv-66j6).
The earlier `launch-editor` advisory applies to Windows only. The local checks are the production build and the Vitest suites, not an exploit test.

The compatibility tests use the installed owners.
Each `minimatch` owner expands valid brace sets and returns from the nested brace inputs in the advisories.
The `@cloudflare/shell` Git commands run on its in-memory file system.
A checkout must refuse to write a file below a directory symlink that leaves the working tree. A symlink is a file that points to another path.
Babel resolves browser targets. Browserslist reads custom usage statistics that contain inherited key names such as `__proto__`.
The PostCSS identifier generator ends when the size is zero. That check runs in a child process.
PostCSS retains a previous source map and refuses an indexed source map with an extreme section offset.
`scripts/screenshot-webp.mjs` converts generated PNG and SVG inputs in a temporary directory and refuses a truncated PNG.

## Advisory refresh

Later advisories reached several versions that the earlier units selected.
An exact override also stops Dependabot from proposing a newer release, so each such advisory stays open until the override changes.
This unit raises those overrides and adds overrides where a parent declares an exact vulnerable version.
Each selected version stays in the major version that its parent declares.
The December advisory fixes below later raise DOMPurify and move the Prisma dev server to `@hono/node-server` major 2.

| Dependency                     | Before    | Selected version | Parent that installs it                                    |
| ------------------------------ | --------- | ---------------- | ---------------------------------------------------------- |
| `hono`                         | `4.12.34` | `4.13.28`        | Cloudflare Sandbox, the MCP SDK, the Prisma dev server     |
| `@hono/node-server` major 2    | `2.0.10`  | `2.1.11`         | The MCP SDK                                                |
| `dompurify`                    | `3.4.13`  | `3.4.18`         | Mermaid and PostHog                                        |
| `ip-address`                   | `10.3.1`  | `10.7.7`         | `express-rate-limit`                                       |
| `@ai-sdk/provider-utils` 4.0   | `4.0.27`  | `4.0.40`         | The AI SDK 3 providers in `ai-gateway-provider`            |
| `cross-spawn`                  | `7.0.6`   | `7.1.2`          | The AI SDK and MCP SDK clients, PostHog plugin utilities   |
| `fast-xml-parser`              | `5.10.1`  | `5.12.1`         | Alchemy's AWS client and just-bash                         |
| `fflate`                       | `0.4.8`   | `0.4.9`          | PostHog                                                    |
| `@grpc/grpc-js`                | `1.14.4`  | `1.14.7`         | Dockerode in Testcontainers                                |
| `lodash`                       | `4.17.21` | `4.18.1`         | Chevrotain in the Prisma dev server                        |
| `postcss-selector-parser`      | `6.0.10`  | `6.1.6`          | `@tailwindcss/typography`                                  |
| `tinypool`                     | `2.1.0`   | `2.1.2`          | `oxfmt`                                                    |
| `terser`                       | `5.46.1`  | Not installed    | Vite, as an optional peer                                  |
| `vitest` and `@vitest/*`       | `4.1.4`   | `4.1.12`         | Workspace test packages                                    |

The parser and build-tool tables above list the new `@fastify/busboy`, `fast-uri`, `qs`, `smol-toml` and `isomorphic-git` versions.

Each selected version is the newest release of its branch, except `@ai-sdk/provider-utils`.
Version `4.0.41` adds `undici@5` as a runtime dependency, and later releases add `undici@6`.
Version `4.0.40` is the newest fixed release without that dependency.
The override applies only to the exact `4.0.27` that the AI SDK 3 providers declare.
At runtime, `ai-gateway-provider` loads the hoisted 4.0 release, as it did before.

Vite declares Terser as an optional peer. The Garden build uses Vite's default minifier, so Terser is no longer installed.
The override applies if a later change selects Terser.
The workspace catalog and the web package declare `vitest@^4.1.12`.
The agent-runtime and brain coverage packages move to `4.1.12`, because each declares an exact Vitest version.

### Filesystem matching

TypeORM `0.3.31` and Testcontainers' `archiver-utils@5.0.2` resolve `glob@14.0.7` through scoped overrides. Both call `glob.sync`. This release resolves `minimatch@11.0.10` and addresses the `glob` cancellation and `minimatch` matching advisories.

Think imports the Agents SDK skill runner, which imports `just-bash` even though the SDK declares it as an optional peer. The web app and agent runtime provide `just-bash@3.6.2` from the workspace catalog. The call-budget Worker test package supplies the same peer as a dev dependency. This release uses its own matcher in place of the `minimatch@10` dependency.

The dependency checks exercise file discovery through TypeORM and both archive owners, and shell glob expansion through the Bash peer resolved from Think. The Worker build and call-budget suite check that the peer can be loaded in the Worker bundle.

### December advisory fixes

DOMPurify moves from `3.4.18` to `3.5.1` for Mermaid and PostHog. The npm audit also found `ws@8.21.0` and `valibot@1.2.0`. Both stay on their current major versions and resolve to `ws@8.23.1` and `valibot@1.4.2`.

The Executor GraphQL plugin declares GraphQL Yoga `^5.17.0`. Yoga moves from `5.17.0` to `5.24.6` inside that range, which installs `@graphql-tools/executor@2.1.0` and `@graphql-tools/utils@12.1.0` without an override. The utils `12` release reads directive variables in a shape that executor `1.x` does not pass. With executor `1.x`, a directive such as `@include(if: $flag)` fails because the variable has no runtime value. A dependency check runs that query through the installed Yoga.

The remaining Dependabot alerts required versions outside their parents' declared ranges. Each override covers an affected dependency or parent.

| Dependency | Selected version | Parent |
| --- | --- | --- |
| `@hono/node-server` | `2.1.11` | Alchemy's Prisma development server and the MCP SDK |
| `katex` | `0.18.2` | Streamdown Math, Mermaid, rehype-katex and micromark-extension-math |
| `protobufjs` | `7.6.6` | `onnx-proto` in `onnxruntime-web` |
| `uuid` | `11.1.1` | ExcelJS |

The `@hono/node-server` override applies to every parent that declares major 1, so a later Prisma dev server release still installs `2.1.11`.

The npm audit also flags `glob@7.2.3` in ExcelJS. Both archive utilities call `glob.sync` and now use `glob@14.0.7`. No package installs `minimatch@3` after this change, so the `brace-expansion` major 1 override is removed. The ExcelJS ZIP reader uses `unzipper@0.12.5`, which also drops the separate path to glob through `fstream` and `rimraf`. Its optional S3 adapter is unused by Garden. The Worker build and spreadsheet read/write checks must pass when updating this reader.

The vendored `better-result` reference has its own Bun lockfile and test toolchain. It uses Vitest `4.1.12` and resolves the remaining Bun audit findings within their existing majors.

Package audits cover the versions that pnpm and Bun install. The ONNX Runtime Web and ExcelJS upstream browser bundles contain their own Protobuf and UUID code. Updating the dependency graph leaves those embedded copies in the published bundles.

### December 11 alert refresh

Ten open Dependabot alerts affected six package families. The eval suite reintroduced vulnerable versions through Promptfoo `0.125.1` and its optional filesystem MCP server. Scoped overrides retain that Promptfoo release while selecting the already-tested `glob@14.0.7`, `minimatch@11.0.10` and `@hono/node-server@2.1.11`. The filesystem server receives the same glob and minimatch overrides, including when optional dependencies are installed later.

The eval manifest now declares `ws@8.23.1`, matching the existing workspace override. Updating only the lockfile leaves Dependabot's manifest alert open.

All parents declaring Protobuf major 7 now resolve `7.6.6`. The separate ONNX schema override also moves from `7.6.5` to `7.6.6`, because `onnx-proto` declares major 6. Reflected decoding refuses a nested field that crosses its message boundary, and recursive `Any.fromObject` conversion stops at the runtime recursion limit.

ExcelJS uses `unzipper@0.12.5` for the sibling-prefix traversal fix. The [advisory](https://github.com/advisories/GHSA-2756-j7rr-9464) lists `0.12.4` as patched, but that published tarball still has the vulnerable string-prefix check. The `0.12.5` tarball contains the [upstream containment fix](https://github.com/ZJONSSON/node-unzipper/commit/dd164d828787396d3b657ec08291dac885c11c87). Both streaming and directory extraction are tested with raw ZIP entries that try to escape into a sibling directory, including backslash paths. Ordinary extraction and the ExcelJS streaming round trip must still work.

The glob checks verify absolute ignores under a directory whose name contains braces and bound amplification in ignore patterns. Promptfoo's matcher also preserves literal names beginning with `!` or `#`, braces and escaped wildcard characters. The transport checks resolve Hono through Promptfoo and exercise request-path refusal and a failed asynchronous WebSocket upgrade.

The published ONNX schema contains static generated decoders; the Protobuf runtime update does not regenerate them or rewrite the browser bundles mentioned above. Those decoders still lack nested-message boundary enforcement. Garden's local embedding path selects the fixed model identifier `Xenova/all-MiniLM-L6-v2`; callers supply text, not model bytes. Loading remote or cached model assets remains an upstream trust boundary. A clean package audit does not prove those embedded decoders have been repaired.

### December 24 alert refresh

Dependabot alerts 241 to 248 affect three package families.

| Dependency   | Before    | Selected version | Parent that installs it                              |
| ------------ | --------- | ---------------- | ---------------------------------------------------- |
| `domutils`   | `3.2.2`   | Not installed    | `@react-email/render`, an optional peer of Resend    |
| `es-toolkit` | `1.45.1`  | `1.54.0`         | Mermaid, and Ink in the Alchemy CLI                  |
| `hono`       | `4.13.23` | `4.13.28`        | Cloudflare Sandbox, the MCP SDK, the Prisma dev server |

The fixed `domutils` release is in major 4, and `htmlparser2@8` declares major 3. No major 3 release has the fix.
Resend loads `@react-email/render` only when a caller passes a `react` email body. Garden passes explicit `html` and `text`, so the override `resend>@react-email/render` removes the optional peer and its parser packages.
To send a `react` email body later, first remove that override and select a renderer without the vulnerable `domutils`.

Mermaid and Ink declare ranges that include `es-toolkit@1.54.0`, so the lock file selects it without an override.
The Hono advisory needs `4.13.26`. Version `4.13.28` also contains the later 4.x security fixes.

The dependency checks send a Resend message without the renderer, refuse a Lambda `Host` header that changes the request path, and refuse code in the `es-toolkit` template options.

### January 2 alert refresh

Dependabot alerts 249 to 269 that were open on 2027-01-02 affect seven package families.

| Dependency                         | Before    | Selected version | Parent that installs it                                          |
| ---------------------------------- | --------- | ---------------- | ---------------------------------------------------------------- |
| `glob`                             | `14.0.7`  | `15.0.14`        | TypeORM, the archive utilities, Promptfoo                        |
| `minimatch` major 11               | `11.0.10` | `11.0.26`        | `glob`, Promptfoo                                                |
| `@isaacs/nonrecursive-glob-match`  | `1.1.0`   | `1.1.15`         | `minimatch@11`                                                   |
| `brace-expansion` major 5          | `5.0.13`  | `5.1.6`          | `minimatch@11`                                                   |
| `js-yaml` major 4                  | `4.3.2`   | `4.3.3`          | The Executor OpenAPI plugin                                      |
| `mongoose`                         | `9.13.2`  | `9.13.5`         | `natural` in Promptfoo                                           |
| `ua-parser-js`                     | `2.0.10`  | `2.0.11`         | `@garden/web`, for the login session table                       |
| `ws`                               | `8.23.1`  | `8.23.4`         | `@garden/evals`, Miniflare, Alchemy, Promptfoo and the AI clients |

These versions replace the earlier `glob`, `minimatch` and `ws` selections on this page.

Two of the `glob` advisories have no fixed release in major 14, so the overrides move to major 15.
Major 15 removes the stream functions and Node 18 support. The installed parents call only `glob.sync`, `globSync`, `escape` and `hasMagic`.
`minimatch@11.0.26` declares `brace-expansion@^5.1.6`. The `brace-expansion` override held `5.0.13`, so it moves in the same change.
The filesystem MCP server keeps the same `glob` and `minimatch` overrides as Promptfoo.
`natural` declares `mongoose@^9.2.1`, so the lock file selects the fixed release without an override.

The dependency checks use the installed owners and fail on the earlier versions:

- Each `glob` owner keeps an excluded file out of its results below a root with braces or a backslash, and when a pattern starts with an excluded directory.
- Promptfoo's `minimatch` does not reuse a cached matcher for different options.
- Promptfoo finds files below a directory whose name contains braces. It found none with `glob@14.0.7`.
- Mongoose does not read options from an own `__proto__` key.
- The OpenAPI YAML parser bounds aliases in a sequence key.
- A WebSocket receiver does not retain the network buffer behind a small fragment.

No check covers the other three `ws` advisories, the two `minimatch` memory advisories, the `minimatch` compile-time advisory or the `ua-parser-js` advisory. For these, the evidence is the installed version.

## Server functions

A server function is an HTTP operation supplied by TanStack Start.
Garden supplies explicit request middleware, so it must include the framework's supported CSRF middleware.
CSRF is a request made through another website.
The middleware applies only to server-function requests and uses the framework's same-origin policy.
Ordinary API routes and OAuth callbacks retain their existing authentication and signature rules.
Private functions still require Garden's current request context and authority checks.

## Connector callbacks

Better Auth 1.7 uses the core `/api/auth/callback/:id` handler for generic OAuth providers.
Garden retains each configured provider's registered `/api/auth/oauth2/callback/:providerId` URL through the supported `redirectURI` option.
A narrow boundary adapter maps only configured provider callback paths to the core handler.
The adapter retains the method, origin, query, and headers. It does not redirect the browser to an arbitrary target.
The same registered URL must appear during authorization and token exchange.
The server plugin remains enabled. The client uses the supported core social-provider APIs.
The server stores the initiating user, session, workspace and provider in Better Auth's `serverContext` through `addOAuthServerContext`.
Client `additionalData` cannot replace these values.
An old authorization attempt without this binding must restart.
Connector authorization uses the core `linkSocial` API. Connector sign-in cannot bypass the workspace link flow.

Database-backed OAuth state must be consumed once before token exchange.
The maintained Better Auth package patch uses the SDK's atomic `consumeVerificationValue` operation after the signed state-cookie check.
The consumed row must match the validated snapshot's ID and value.
A missing, changed, expired, or already consumed row refuses the callback before exchange.
An invalid browser cookie cannot consume a valid state.
The patch does not change cookie-backed state or hold a database lock across token exchange.

The account adapter uses a short PostgreSQL transaction after token exchange.
A transaction advisory lock uses the provider and remote account ID to serialize an identity that has no row yet.
This identity is global in the installed SDK's `findAccountByKey` contract.
The adapter locks the user and workspace references, the account, the session, and the membership before it checks current authority.
User and workspace key-share locks block removal without conflicting with callback receipt references.
The adapter checks session expiry after all lock waits and again after the account write.
The delegated Drizzle adapter writes through that same transaction.
The normal auth adapter retains its existing `transaction: false` behavior and passes its guarded adapter to nested SDK operations.
No schema or migration change is required.

The account after-hook records completion only after an actual account write commits.
If the receipt cannot be recorded, the callback returns an error and does not emit a success receipt.
The account can already be saved in this case. The user must refresh the connections page.
Replaying the consumed state cannot repeat the write.

Google unlink uses the auth account row ID required by Better Auth 1.7.
The server looks up that ID among the caller's accounts before it applies Garden's password and Google unlink policy.
Password removal remains refused.

## Rich-text editor dependencies

Tiptap is the rich-text editor library of `@garden/web`. Tiptap uses ProseMirror for its document model and view.
`ContentEditor` is the only Tiptap editor. Issue, comment, reply and create-issue forms use it.
All `@tiptap/*` packages use the exact version `3.33.0`. The Tiptap packages declare exact versions of each other, so the versions must stay equal.

| Dependency          | Before   | Selected version | Advisory fixed                                                     |
| ------------------- | -------- | ---------------- | ------------------------------------------------------------------ |
| `@tiptap/*`         | `3.22.4` | `3.33.0`         | Markdown attribute parse time (3.30.5), `mergeAttributes` (3.30.4) |
| `prosemirror-view`  | `1.41.8` | `1.42.9`         | Attribute validation for pasted slice context (1.42.3)             |
| `prosemirror-model` | `1.25.4` | `1.25.13`        | None. `@tiptap/pm` `3.33.0` declares `^1.25.12`.                   |
| `linkifyjs`         | `4.3.2`  | `4.4.0`          | None. The link extension declares it.                              |

Version `1.43.0` of `prosemirror-view` is in the declared range. The lock file keeps `1.42.9`, because `1.43.0` was released on 2026-11-19 and changes mouse selection handling.
No override holds this version. A later lock update can select `1.43.0`.

A slice context is the list of parent nodes that ProseMirror writes into the `data-pm-slice` attribute of copied HTML.
The paste extension of Garden sends HTML with this attribute to the ProseMirror paste path.
The patched view runs attribute validators for the parent nodes in the slice context.
Garden node attributes declare no validators. Thus the patch does not change the result of a Garden paste.
The ProseMirror model ignores context attributes that a node does not declare.

The vulnerable Markdown attribute parsers are in `@tiptap/core`. The upstream mention extension uses the inline parser.
The Garden mention extension replaces that tokenizer. The Garden editor did not show the slow parse with the old version.

The compatibility tests render the actual `ContentEditor` with Garden extensions.
They load and save headings, marks, lists, quotes, code blocks, tables, mentions and file cards.
They type Markdown shortcuts, typography and a URL, and set and refuse links.
They paste plain Markdown, a URL over selected text, and HTML from another Garden editor.
Separate tests check the patched parse time, the `mergeAttributes` prototype result and slice-context validation.

## Acceptance

Run focused callback, session, middleware, serialization, proxy, and shell regressions.
Run workspace tests, typechecks, build, lint, formatting, and the production dependency audit.
Record remaining audit findings without an ignore rule or a lower severity threshold.
Actual provider callbacks and retained-target deployment require their separate authorized environment evidence.

## Verification boundary

The [verification map](../../../.agents/skills/verify/features/auth-security.md) names the local handler and database tests.
The callback tests use real signed session cookies, OAuth state, Drizzle queries and isolated PostgreSQL.
External token exchange and capability discovery use local fixtures.
The Start tests execute the installed request handler with Garden's middleware and a test server-function resolver.
The ordinary-route preservation check exercises only the middleware filter.
These checks do not qualify actual provider credentials, a deployed callback, or signed external transport.

## Sources

- [Better Auth OAuth server context](https://github.com/better-auth/better-auth/blob/main/docs/content/docs/concepts/oauth.mdx).
- [TanStack Start middleware](https://tanstack.com/start/latest/docs/framework/react/guide/middleware).
- Installed Better Auth 1.7.16 public adapter types, `findAccountByKey`, state and callback source.
- Installed Drizzle adapter transaction source and PostgreSQL row-lock behavior.
