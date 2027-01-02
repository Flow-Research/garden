---
title: Run the tests
description: Run all Garden tests, one package's tests, a single test file, or the Postgres integration tests.
status: current
owner: '@Umoren'
last_reviewed: 2027-01-02
---

Garden uses Vitest in every package. The root `pnpm test` script runs `turbo run test`, which runs `vitest run` in each package that has a `test` script.

## Run every test

From the repository root, run:

```bash
pnpm test
```

CI splits this work across jobs in `.github/workflows/ci.yml`. The `Checks` job runs every package except `@garden/web` and `@garden/agent-sdk-call-budget`. The `Web tests (1/2)` and `Web tests (2/2)` jobs run `@garden/web` as two Vitest shards in parallel, and the `Agent SDK call budget` job runs that package alone. The three `Brain run authorization` jobs split the `packages/agent-runtime/src/brain-run-authorization.*.integration.test.ts` files by case with `GARDEN_ITEST_CASE_SHARD`. The required `Verify` check requires `Checks` to pass and every web and Brain run authorization shard to report that its Vitest step passed. `Checks` and the web shards also start HelixDB, and CI sets `GARDEN_ITEST_HELIX=1` for the `@garden/brain` and `@garden/web` tests.

To reproduce one web shard locally:

```bash
pnpm --filter @garden/web exec vitest run --shard=1/2
```

## Run one package

To run the tests for one package, filter by its package name:

```bash
pnpm --filter @garden/web test
pnpm --filter @garden/agent-runtime test
pnpm --filter @garden/db test
```

## Run a single test file

Pass the file path, relative to the package, after the filter:

```bash
pnpm --filter @garden/web test src/lib/server/invitations.integration.test.ts
```

To run one test by name, add `-t`:

```bash
pnpm --filter @garden/web test src/features/automations/queries.test.ts -t "polls while a run"
```

To rerun on save, call Vitest in watch mode:

```bash
pnpm --filter @garden/web exec vitest src/features/automations/queries.test.ts
```

## Test environments in `@garden/web`

`apps/web/vitest.config.ts` defines two Vitest projects. `.test.ts` files run in the `node` project, and `.test.tsx` files run in the `jsdom` project. A `.ts` test that needs browser globals such as `window` or `document` opts in with a first-line comment:

```ts
// @vitest-environment jsdom
```

The `jsdom` project also loads DOM matchers, browser polyfills, and skeleton fixtures from `vitest.setup.ts`. An environment comment gives a `.ts` test browser globals. If that test also needs the shared setup, import `vitest.setup.ts` in the test file.

To run one project:

```bash
pnpm --filter @garden/web exec vitest run --project node
```

## Run the Postgres integration tests

Integration tests start a real Postgres container. They call `startTestDb` or `withTestDb` from `@garden/db/testing`, which lives in `packages/db/src/testing/container.ts`. Without a shared container, each call starts `postgres:16-alpine` through testcontainers. It waits for the database-ready log messages and the internal and mapped host ports before it applies migrations from `packages/db/drizzle`. A log message alone does not prove that the host can connect.

1. Start Docker. Testcontainers needs a running Docker daemon. If Docker listens on a non-default socket, set `DOCKER_HOST`. Turbo passes it through.
2. Run the test file or the package:

   ```bash
   pnpm --filter @garden/web test src/routes/api/-automations.integration.test.ts
   ```

There is no separate integration script. Integration test files end in `.integration.test.ts` by convention and run with `pnpm test` like any other test. Without Docker, those files fail.

The agent-runtime approval, Executor, GitHub assignee, and skill assignment suites also use this helper. Database setup failures fail the suite. CI sets `GARDEN_SHARE_TEST_POSTGRES=1` so the agent-runtime Vitest project uses one disposable Postgres container. Before any test worker starts, the global setup migrates one template database on that container. Each helper call then clones the template into its own database and drops that database at cleanup, so migrations run once per test run instead of once per call. Calls that pass `migrationsUpTo` create an empty database and apply only the migrations up to that number. This applies to every agent-runtime test that uses the shared container. Vitest stops the container after the project finishes. Use the same flag to use a shared container locally with the full agent-runtime test command.

To run these four suites:

```bash
pnpm --filter @garden/agent-runtime test src/runtime-mcp-controller.approval.test.ts src/runtime-mcp-controller.executor.test.ts src/runtime-mcp-controller.github-assignees.test.ts src/skills-assignments.test.ts
```

## Add a route to the authorization matrix

`apps/web/src/routes/api/-authorization-matrix.integration.test.ts` calls each endpoint in its `CASES` table as every kind of caller: workspace owner, admin, Team owner, Team member, former Team member, plain member, former workspace member, a person from another workspace, and someone signed out. Sessions and role checks come from Better Auth and the database. The `makeContext` helper in `teams/-fixtures.ts` stubs the permission check, so a test that uses it does not prove role enforcement.

The suite finds every API route and method by loading the route files and the Effect `GardenApi` contract. It fails when an endpoint is in none of these lists, or in more than one:

| List | Holds |
| --- | --- |
| `CASES` | Endpoints the matrix runs |
| `EXEMPT` in `-authorization-inventory.ts` | Endpoints that do not decide access by workspace role or membership, with what protects them instead |
| `PENDING` in `-authorization-inventory.ts` | Older endpoints that still need a case |

Do not add a new endpoint to `PENDING`. The suite cannot tell a new entry from an old one, so reviewers must refuse it.

1. Add an entry to `CASES`, and remove the endpoint from `PENDING` if it is there. List in `allowed` who gets the success status. Everyone else must get `403`, or `401` when signed out.
2. For a read, set `reveals` to text that appears only when the caller can see workspace A's data. For a write, the suite checks that an allowed call changes workspace A's rows and a denied call does not. If the route writes a table that `workspaceRows` does not read, add that table.
3. If a caller can succeed without reaching workspace A, such as listing their own workspace, set `reaches` to the callers who do reach it.
4. Take the expected access from the feature page, not from what the route returns today. If they disagree, fix the one that is wrong. Report a security hole as `SECURITY.md` describes.

```bash
pnpm --filter @garden/web exec vitest run src/routes/api/-authorization-matrix.integration.test.ts
```

The inventory covers API routes only. It does not see server functions, or the realtime and agent connections that `apps/web/src/server.ts` handles before the router. [Known gaps](../../reference/known-gaps.md) tracks what is not proved yet.

## Run the Helix integration tests

Some `@garden/brain` and `@garden/web` tests need HelixDB on port 6968. Vitest skips them unless `GARDEN_ITEST_HELIX=1`.

1. Start Docker, then a disposable HelixDB. If `pnpm offline:up` is running, it already uses that port, so skip this step.

   ```bash
   docker run -d --rm --name garden-itest-helix -p 6968:8080 ghcr.io/helixdb/helixdb:v0.0.21
   ```

2. Run the tests:

   ```bash
   GARDEN_ITEST_HELIX=1 pnpm --filter @garden/brain test
   ```

   ```bash
   GARDEN_ITEST_HELIX=1 pnpm --filter @garden/web test src/lib/server/meeting-source src/lib/server/brain-person.integration.test.ts
   ```

3. Stop the disposable HelixDB:

   ```bash
   docker stop garden-itest-helix
   ```

## Add a test that only runs with an environment variable

A suite gated with `describe.skipIf(process.env.X !== '1')` passes silently wherever `X` is unset. `pnpm verify:gated-suites` fails CI unless a step in `.github/workflows/ci.yml` sets `X` to the gate's value and runs the file, either by naming it or by running its whole package. A suite that needs a service CI cannot run goes in `scripts/gated-suites-allowlist.json` with the reason. Examples include the Ollama model test and the [live meeting extraction evaluation](../../concepts/features/meeting-notes.md#how-to-verify-it).

## Run native Brain authority tests

CI runs these tests in three `Brain run authorization` jobs. They use disposable Postgres and Helix containers and a real Worker runtime. Each case gets its own Postgres database and its own workerd; each test file shares one Helix container and one built Worker bundle. The suite is split by area into four files, and its shared setup lives in `packages/agent-runtime/fixtures/brain-run-suite.ts`. Model responses come from a controlled loopback server. No model-provider credentials are required. The fixture validates its test-only bindings before it uses a fault or synthetic endpoint.

```bash
GARDEN_ITEST_HELIX=1 pnpm --filter @garden/agent-runtime exec vitest run --maxWorkers=1 \
  src/brain-run-authorization.run-guards.integration.test.ts \
  src/brain-run-authorization.write-back.integration.test.ts \
  src/brain-run-authorization.entry-boundaries.integration.test.ts \
  src/brain-run-authorization.memory-and-context.integration.test.ts
```

Set `GARDEN_ITEST_CASE_SHARD=1/3` (or `2/3`, `3/3`) to run one CI shard's cases. Cases listed in `staleCases` are skipped until their tracking issue is resolved.

The harness writes each case's worker files to a `garden-g06-case-*` folder and each test file's instrumented bundle to a `garden-g06-instrumented-*` folder in the system temp directory. It removes a case folder after the case's teardown checks coverage, and the bundle folder in the file's `afterAll`. Set `GARDEN_ITEST_KEEP_TMP=1` to keep a failed case's folder, and its file's bundle, for debugging; the test log prints their paths. CI fails the Brain run authorization job if any `garden-g06-*` folder is left after the run.

## Run the other checks CI runs

CI also runs these root scripts. Run them before you open a pull request:

```bash
pnpm format
pnpm lint
pnpm verify:code-policy
pnpm typecheck
pnpm verify:connectors
pnpm verify:docs
pnpm verify:gated-suites
pnpm verify:deploy-config
```
