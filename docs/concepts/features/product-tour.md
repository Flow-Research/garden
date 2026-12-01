---
title: Product tour
description: The first-run guided tour of the sidebar surfaces, how it moves between pages, and how Garden records that a user has finished it.
status: current
owner: "@Umoren"
last_reviewed: 2026-12-01
---

## What the feature does

A signed-in user who has not seen the product tour gets it the first time the app shell opens a workspace. The tour opens each sidebar surface in turn, from Home to Teams, and explains what it is for. Finishing or dismissing it records the time on the user account, so the tour does not show again on any device or browser.

## Why it works this way

- **Completion lives on the account, not the browser.** `user.product_tour_completed_at` is a Postgres column, so a new device, a private window, or cleared site data does not bring the tour back. A `localStorage` flag was rejected for that reason.
- **Skipping counts as done.** The close button and Escape end the tour the same way Done does. Showing it again to someone who closed it on purpose would be a nag. Clicking the dimmed page does nothing, so a stray click cannot end it.
- **One stop per sidebar surface.** `TOUR_STOPS` in `apps/web/src/features/product-tour/steps.ts` lists the stops. Each stop names a sidebar item id, and the route comes from `NAV_ITEMS`, so the tour cannot point at a route the sidebar does not have.
- **The sidebar item is the anchor.** The sidebar stays mounted while pages change, so each stop's element exists before its page loads. The tour navigates first, then moves to the stop. The highlighted item cannot be clicked during the tour, which keeps the page and the popover in step.
- **Phones get centered popovers.** Below 768px the sidebar is a closed drawer, so stops show centered over the page they open.
- **driver.js draws the tour.** Garden themes it with the `garden-tour` popover class and semantic tokens, so it follows light and dark mode.

## Scope

In scope:

- Auto-start in the app shell for users with no `product_tour_completed_at`.
- Next and Back navigate between surface routes.
- Done, the close button, and Escape record completion.
- Desktop and phone layouts, light and dark themes.

Out of scope:

- Replaying the tour from a menu.
- Per-surface tours inside a page, such as the Tasks board.
- Showing the Teams › Issues child, which only admins see.
- Analytics on where users leave the tour.

## What the user sees

1. After sign-up, or the first sign-in after this feature shipped, the shell opens a centered "Welcome to Garden" popover over a dimmed page.
2. Next opens Home and points at its sidebar item. Each Next opens the next surface and points at it, with "n of 12" progress.
3. Back returns to the previous surface.
4. The last stop says how to open search. Done, the close button, or Escape ends the tour. It does not return after reload or on another device.
5. If saving completion fails, a toast says so. The tour stays hidden for this session and shows again on the next load.

## Where it lives

- `apps/web/src/features/product-tour/product-tour.tsx`: `ProductTour`, mounted once in `AppShell` (`apps/web/src/components/shell/app-shell.tsx`). It starts driver.js from a `useSyncExternalStore` subscription and tears it down on unmount without recording completion.
- `apps/web/src/features/product-tour/steps.ts`: `TOUR_STOPS` and `tourStopRoute`.
- `apps/web/src/features/product-tour/product-tour.css`: the `garden-tour` theme.
- `packages/ui/components/shell/app-sidebar.tsx`: each item row carries `data-nav-id`, which the tour targets.
- `apps/web/src/routes/api/me.ts`: `PATCH /api/me` with `{ "product_tour_completed": true }` stamps the time.
- `apps/web/src/lib/server/auth-bootstrap.ts`: returns `product_tour_completed_at` with the shell user.
- `packages/db/src/schema/users.ts`: `productTourCompletedAt` column, migration `0071`.

## Data and permissions

The tour reads the signed-in user from the auth store. It writes only that user's own `product_tour_completed_at` through `PATCH /api/me`, which requires a session and updates the session user's row. The client cannot choose the stored time.

## How to verify it

See the [product tour verification map](../../../.agents/skills/verify/features/product-tour.md). `steps.test.ts` checks that every stop resolves to a sidebar route.

## Gaps and follow-up

- No replay entry point. To see the tour again, clear `product_tour_completed_at` for the user in the database.
- Users who existed before this feature see the tour once on their next load.
