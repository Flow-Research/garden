# Easy-to-review pull request

Pstack skill: `pstack:make-pr-easy-to-review`.

## What it checks

A reviewer can tell from the PR alone what changed, why, which files matter, and what the risk is. Commits are grouped in dependency order (storage, logic, wiring, surface, tests). Mechanical changes are kept apart from logic changes. The description matches the final diff. Rewrite history only with the author's agreement, and confirm the final tree is unchanged.

## When to apply it

Before you open a pull request, and again before you mark it ready after review changes.

## Example that passes

`.github/pull_request_template.md` and `scripts/verify-pr-contract.mjs:7-16` require What changed, Why, Scope, Verification, and Risk sections. `docs/reference/pr-contract.mdx` documents those sections. A PR that passes the contract gives the reviewer a fixed place to look for each answer.

## Example that fails

A PR description written before the last round of review changes, so it describes code the diff no longer contains. The contract can't detect this. Read the description against the final diff.
