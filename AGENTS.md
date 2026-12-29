## Garden contribution standard

Every Garden change follows `.agents/skills/contribute/SKILL.md`. This is the
repository's pstack-based work sequence for people and agents.

Before editing, read `docs/README.md` and the documents that define the
affected feature, architecture, UI rules, and known gaps. Add or update the
matching feature document in the same change as new behavior.

Pstack is the default workflow for agents that have it. Contributors without
pstack follow the same scope, design, implementation, proof, review, and
handoff steps. Do not treat pstack as a runtime dependency of Garden.

Architecture diagrams in `docs/diagrams/` must match the code. When a change
touches what a diagram shows (components, a run flow, the host protocol, or
storage), update the diagram and its "checked against" commit in the same pull
request. Follow `.agents/skills/diagrams/SKILL.md`. The PR contract enforces
this for the paths in `docs/diagrams/manifest.json`.

Session rules:

- When talking to the user, sacrifice grammar for concision. Drop articles, punctuation, capitalization — whatever shaves words without losing meaning.
- Small, reversible, local edits that follow directly from the request (fixing a typo, running tests, reading code) can proceed without asking.
- Stop and get the user's decision before any structural choice: new tables or schema changes, new abstractions or modules, new dependencies, changes that cross package boundaries, or picking between two viable designs. Present the options with the tradeoff and a recommendation, then wait.
- Before implementing a non-trivial task, ask the user for their intended design if they have not given one. Compare your plan to theirs and surface every divergence explicitly.
- Never merge PRs. The user reads every diff and merges themselves.
- Greenfield codebase, no users to preserve — rip things out and reshape data structures freely; ship the cleanest version of the change. Hold every line to production quality: rigorous code, thoughtful UX, real product thinking. Scope stays narrow; craft stays high.
- No overengineering. Pick the simplest approach that fits the codebase and the task.
- Product feel matters: the app should feel fast, snappy, and local-first. Prefer proper caching, preloading, optimistic updates, and reuse of warm UI/runtime state so users rarely see loading states.
- Use `better-result` as a typed workflow toolkit, not just an error wrapper. Model rich product/domain outcomes in `Result.ok(...)`; reserve `Result.err(...)` for recoverable operation failures callers must handle. Prefer `Result.gen`, `Result.await`, `andThen`, `mapError`, `tryRecover`, `tap`/`tapBoth`, and boundary `.match(...)`/`matchError(...)` over scattered `isOk()`/`isErr()` branching, nullable sentinels, booleans, or thrown domain exceptions.
- Never use `try/catch`. `pnpm verify:code-policy` enforces this, together with the `useEffect` ban and the `as any` / `as unknown as T` ban, against `scripts/code-policy-baseline.json`. New violations fail CI. After you remove one, run `pnpm verify:code-policy --update` so the baseline only shrinks. `pnpm verify:code-policy` enforces this, together with the `useEffect` ban and the `as any` / `as unknown as T` ban, against `scripts/code-policy-baseline.json`. New violations fail CI. After you remove one, run `pnpm verify:code-policy --update` so the baseline only shrinks.
- React `useEffect` is banned. Use loaders, server functions, event handlers, subscriptions, or derived state instead.
- For API and server boundary validation, prefer shared Zod schemas and use `drizzle-zod` where DB-backed shapes should stay in sync with Drizzle schema.
- Only invoke skills once you understand the problem surface — never preemptively. First read the relevant files, confirm what the task actually touches, then decide if a skill applies. If you invoke a skill, state which one and why it fits the verified surface.
- When listing available skills to the user, do it as a check — name only the ones whose trigger conditions match what you've already verified about the task. Do not dump the full skill list or claim a skill is relevant before you've looked at the code.
- The `better-result` skill applies when you've confirmed the change touches TypeScript Result workflows, error handling, domain outcomes, callback statuses, retries, serialization, or tagged errors. Read its bundled `opensrc/better-result` source before non-trivial changes. Don't invoke it for unrelated edits (docs, config, non-TS files).
- Don't start, stop, kill, or restart local servers casually. If you genuinely need a running server (e.g. to verify a fix end-to-end, smoke-test a UI change, or reproduce a bug), reuse an already-running port first; only start your own when nothing's listening. Always tear down anything you started.
- Use the dedicated root `pnpm dev` orchestration for local development. Executor connector APIs and MCP Durable Objects are part of the Garden web Worker; there is no separate connector or MCP-proxy service to boot.
- Do not use `git stash` by default. Multiple agents may be working concurrently on this branch and a stash hides their in-flight work from them. If the user explicitly asks to stash, do it. Otherwise, stage clean commits by path with `git add <files>` and let unrelated dirty files stay in the working tree.
- Commit after every major change. Stage only the files relevant to that change with `git add <files>` and write a focused commit message — don't batch unrelated work into one commit, and don't leave large completed work uncommitted.

Package rules:

- Package-specific rules live in an `AGENTS.md` next to the code, with a `CLAUDE.md` symlink beside it. Read the one for each package you touch:
  - `apps/web/AGENTS.md`: TanStack docs and UI terminology.
  - `packages/agent-runtime/AGENTS.md`: Cloudflare Agents SDK and MCP storage.
  - `packages/db/AGENTS.md`: schema migrations.
- Codex reads one instruction file per directory (`AGENTS.override.md` if present, else `AGENTS.md`) from the repository root down to its working directory. Claude Code reads a nested `CLAUDE.md` when it reads files in that directory. Start Codex in the package directory, or read the package file yourself, when you work in one package from the root. Sources: https://code.claude.com/docs/en/memory and https://developers.openai.com/codex/guides/agents-md.

Cloudflare run orchestration:

- Treat Cloudflare Workflows as the durable execution, retry, wait, resume, and cancel boundary for long-running issue/automation runs. Do not add a second recovery layer (`Think.chatRecovery`, manual `runFiber`/`stash`, orphaned transcript scrubbers, timeout loops) unless the installed SDK/docs prove Workflows cannot own that concern.
- Use SDK primitives before writing glue: `Think.saveMessages` for programmatic turns, `waitUntilStable` before server-driven messages that may overlap, `Workflow.waitForEvent`/`sendEvent` for resume/cancel, Agent callable RPC for DO boundaries, and workflow instance IDs for idempotency.
- `override` on `Think` subclasses is normal hook usage (`getModel`, `configureSession`, `beforeTurn`, `beforeToolCall`, `onStepFinish`, `onChatResponse`). Monkey-patching, method reassignment, loose method references, custom transcript repair, or duplicate queue/resume layers are debt until proven necessary.
- Automations are a separate product surface and run ledger. They must not be modeled as issues, create kanban cards, use `issue_run` as their execution path, or keep issue compatibility paths. If an automation truly needs to touch issues, that is explicit domain behavior in its prompt/tools, not the orchestration model.
- No loose automation configs. Automation templates, execution config, output config, run input, capabilities, required skills, required connectors, and result payloads must be defined through one typed registry/shared Zod schema. Do not scatter ad hoc `jsonb` shape checks, optional config blobs, stringly `kind` branches, or UI-only schema guesses. If a new automation type exists, add or update the canonical template/contract schema first, then have UI, API, DB writes, and runtime read that same shape.
- Do not invent arbitrary timeout values. Use SDK/platform defaults first; only add a timeout when a measured failure or documented limit requires it, and explain why that exact bound is correct.
- Do not mix product semantics with infrastructure recovery. Recovery hooks should preserve or resume SDK/runtime state; they must not rewrite user-facing tool payloads, reinterpret business actions, or transform HITL/product flows unless a product requirement explicitly asks for that behavior.
- Bad framing: "MVP", "fallback", "compat", or "safety net" is not a reason to keep glue. Say exactly which SDK/platform gap requires it, link the source, and delete the path when the gap is gone. Greenfield default is remove/reshape, not preserve.

General code hygiene:

- Comments state what the code cannot: a constraint, an external quirk, or a non-obvious invariant, with a source link when one exists. Exported APIs get a short JSDoc on what they do and why they exist. Do not narrate the change: "before/after" behavior, debugging history, and sources consulted belong in the commit message and PR, because they stop being true once the change merges. Do not restate what names and types already say. Prefer encoding a constraint as a type, lint rule, or test over writing it down.
- Prefer `rg` over `grep` for code search. When searching `.`, use `rg` first.
- Never destructure methods off an object you'll then call. Either call as `obj.method(...)` or bind explicitly (`obj.method.bind(obj)`). Loose method references quietly drop `this`.

Local dev URLs:

- Default local web URL is `http://localhost:3000`.
- Use root `pnpm dev` for normal development. It boots the Garden web Worker, including its in-process Executor connector and MCP surfaces.
- Local development variables live in root `.env`; auth/OAuth callbacks target `localhost:3000` through that file and `apps/web/wrangler.jsonc`.
