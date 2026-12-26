# Workflows

Use a local database. Do not run workflows against garden-dev: a run calls a
real agent and writes to its tools.

## List (`/workflows`)

1. Open `/workflows` with no workflows. The template cards and **Start from
   scratch** show.
2. Create a workflow from a template with a daily schedule. It appears with
   its first prompt line, "Runs as <agent> · Next run <today or tomorrow>,
   <time>" in the schedule's time zone, and "No runs yet".
3. Use **Run now** on it, then fail one run (for example, stop the agent's
   model). The row shows a square per run, oldest first; hovering a square
   names its status. **Failing** counts it once the newest finished run
   failed.
4. Leave an active scheduled workflow past a fire time without a run (stop the
   trigger Durable Object). **Gone quiet** counts it. A weekly workflow
   midweek does not count.
5. Turn a workflow off. Its row says **Off** and it leaves Gone quiet.
6. Open `/automations` and `/automations/<id>`. Both redirect to `/workflows`.

## One workflow (`/workflows/<id>`)

1. Switch **On** off and on. Each change shows a toast, and Run now is
   disabled while off.
2. **Edit** the name and prompt. The page and the list show the change.
3. Add a schedule with a time zone, then delete it from **When it runs**.
4. A failed run names one reason from its saved error type. A skipped run
   says another run was still going. Each run shows its source, steps and
   tokens.
5. Turn on debug mode in Settings. Each run shows its trace timeline.
6. **Delete workflow** asks first, then returns to the list.

## One run (`/workflows/<id>/runs/<runId>`)

1. Open a run from **Open run**. The link opens in a new tab with a
   modifier-click.
2. The page shows the status, what happened from saved data, steps, tokens
   and the cached share, and the step list with each tool's connector and
   outcome. No tool input or output appears.
3. Sign in as someone outside the workspace and open the same URL. The page
   says **Run not found**, and the API answers 403.

Check each page at phone width and in dark and light themes.
