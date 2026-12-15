# Sequence verifiable units

Pstack skill: `pstack:principle-sequence-verifiable-units`.

## What it checks

Large work is split into small units. Each unit ends in a state you can check, and you check it before you start the next one. Commits and pull requests are stacked in the order that proves the change: for example, the failing test first, then the fix.

## When to apply it

Sweeps, migrations, runs of similar edits, and any pull request with more than one commit.

## Example that passes

`scripts/verify-code-policy.mjs:6-17` describes a per-file baseline that only ever shrinks. Each removal of a `try/catch` or `useEffect` is one unit: CI checks that file's count, and `--update` records the new, lower count. A batch of removals can't hide a new violation, because the counts are per file.

## Example that fails

No current Garden example found. Look for a pull request whose commits only build when applied together, or a sweep that was checked only at the end.
