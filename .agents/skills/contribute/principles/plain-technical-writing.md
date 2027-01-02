# Plain technical writing

Pstack skill: `pstack:technical-writing`.

## What it checks

Docs are written so a tired engineer understands them on the first read. Pick one mode per document: tutorial, how-to, reference, or explanation, and don't mix them. Use short everyday words, say who does what, and use the real symbol, file, or command name instead of describing it. Cut words that do no work.

## When to apply it

Feature docs, design docs, READMEs, PR descriptions, commit messages, and code comments.

## Example that passes

`docs/reference/pr-contract.mdx` is pure reference. It lists the required headings and the rule for each section in a table, and it names the exact strings the checker looks for, such as `Documentation: not needed`.

## Example that fails

`packages/db/src/runtime.ts:33-36` is a `TODO(effect)` comment that argues for a future rewrite ("would make acquire/close explicit and leak-proof…"). That is a design proposal inside a code comment, with no issue link. It belongs in an issue or a design doc.
