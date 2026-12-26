# Decision trail

Pstack skill: `pstack:show-me-your-work`.

## What it checks

Long-running or unattended work leaves one log with a row for each decision. Each row has a timestamp, the work stream, what was chosen, why, a pointer to evidence (a commit, PR, `file:line`, or artifact path), and the result. Rows are only ever added: a wrong call gets a new row that supersedes it. Before handoff, check the log against what actually happened.

## When to apply it

Work that spans several sessions or contributors, and any run where nobody watches each step. The PR template's "I recorded decisions for long-running or multi-contributor work" item refers to this log.

## Example that passes

`scripts/code-policy-baseline.json` is a committed record of a decision: the violations that were accepted at one point, by file. A reviewer can read its git history to see when each count dropped.

## Example that fails

No current Garden example found. Look for a multi-session change where the reasons behind its choices exist only in chat.
