Rules for `packages/db`. Shared rules live in the root `AGENTS.md`; these add to them.

Schema and migrations:

- For schema migrations, edit the Drizzle schema first and run `pnpm --filter @garden/db db:generate`. Do not hand-write raw schema SQL. Raw SQL is only acceptable for data migrations or hand-authored data repair/backfill steps that Drizzle cannot generate.
