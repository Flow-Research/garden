---
title: Isolated eval deploy target
description: Decision record for running Garden's evals on a fourth deploy target with its own database, Helix stack and Cloudflare resources, guarded by a pinned database identity.
status: decision
owner: "@Umoren"
last_reviewed: 2026-12-07
---

**Date:** 2026-12-07. **Outcome:** accepted. The design is [Spec: an `eval` deploy target](https://github.com/Flow-Research/garden/blob/dev/docs/specs/eval-copy.md). The first slice adds the target, its deploy script and its guards. See [Eval environment](../concepts/features/eval-environment.md).

## Context

Garden's evals write real data through Garden's public APIs. Until now they could only point at `garden-dev`, so test issues, chats and Brain notes landed next to the team's real data. Dev and staging also share one Helix stack.

## Decision

- Add a fourth deploy target, `eval`, with its own Worker, buckets, Hyperdrive, D1, Workflows, sandbox, AI Gateway, Neon branch and Helix stack.
- Deploy it from GitHub Actions at the start of each eval run, never from Workers Builds.
- Pin the eval database's identity in `deploy-targets.mjs`: the full direct and pooled Neon host names and the database name. Refuse any other URL, any URL without `sslmode=require` or stronger, and any option that can redirect the connection, before migrations run.
- Pin the eval Helix host by its SHA-256 (`helixHostSha256`), not by name: the address contains the IP of a server that also runs production, and the repo is public. Accept only https on port 443 with no credentials, path, query or fragment.
- Keep a second guard: the database may only hold workspaces whose slug starts with `garden-eval`.
- Put the guards in `packages/eval-fixtures`. The root deploy script starts them as a child process with `node --import tsx`, because a root script cannot import a workspace package.

## Alternatives rejected

- **Compare the eval URL with dev's and staging's URLs.** The eval environment does not hold those URLs, so the comparison never runs where it matters.
- **A marker row in the eval database.** It adds a manual step, and an empty database needs a special case before its first migration.
- **Look the branch up through the Neon API.** It needs a new Neon API secret.
- **Check only the first label of the host.** Another host can start with the same label.
- **Refuse the shared Helix gateway by name.** The first build did this, but production does not use that name, so the denylist protected nothing.
- **Pin the Helix hostname in plain text.** It would publish the production server's IP.

## Consequences

- Moving the eval Helix to a new address changes its hash. Update `helixHostSha256` in the same PR, and deploys refuse until it changes.
- Recreating the eval Neon branch changes its endpoint. The pin in `deploy-targets.mjs` must change in the same PR, and deploys refuse until it does.
- `packages/eval-fixtures` depends on `tsx` directly, as the loader for the scripts the deploy and the reset start.

- The reset holds a Postgres transaction lock across the wipe and seed. This prevents another reset from wiping the same stores concurrently and makes the Postgres wipe and seed atomic.
- Helix and R2 writes commit independently. If one fails, Postgres rolls back and the command reports the failed stage. The next reset can repeat the wipe because the Helix marker survives and the R2 delete loop accepts empty buckets.
