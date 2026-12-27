Rules for `apps/web`. Shared rules live in the root `AGENTS.md`; these add to them.

TanStack docs:

- This repo has TanStack skill docs installed inside `node_modules/@tanstack/**/skills/**/SKILL.md`.
- Read those before changing TanStack Start, Router, auth guards, loaders, server functions, or related routing patterns.
- Useful commands:
  - `sed -n '1,260p' node_modules/@tanstack/router-core/skills/router-core/SKILL.md`
  - `sed -n '1,260p' node_modules/@tanstack/start-client-core/skills/start-core/SKILL.md`
  - `sed -n '1,260p' node_modules/@tanstack/router-core/skills/router-core/auth-and-guards/SKILL.md`
  - `find node_modules/@tanstack -path '*/skills/*/SKILL.md' | sort | sed -n '1,260p'`

Terminology:

- "Context menu" or "explore menu" refers to the inner rail (the context rail tied to the active tab), not the sidebar rail.
