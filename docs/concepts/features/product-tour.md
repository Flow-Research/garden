---
title: Product tour
description: The first-run guided tour of the sidebar surfaces, how it moves between pages, and how Garden records that a user has finished it.
status: current
owner: "@Umoren"
last_reviewed: 2026-12-02
---

## What the feature does

A new user gets the product tour the first time the app shell opens a workspace. The tour opens each sidebar surface in turn, from Home to Teams, explains what it is for, and points at the controls that matter on that page, such as the chat composer and its Connect your apps tray. Finishing or dismissing it records the time on the user account, so the tour does not show again on any device or browser.

## Why it works this way

- **Only new users get it.** When migration `0072` ran, it set `product_tour_completed_at` on every account that still had null, and kept the time on accounts that already had one. That run is the cutoff, not the release of the tour: accounts that existed then do not see the tour, and accounts created after it start with null and do.
- **Completion lives on the account, not the browser.** `user.product_tour_completed_at` is a Postgres column, so a new device, a private window, or cleared site data does not bring the tour back. A `localStorage` flag was rejected for that reason.
- **Hide first, then save.** Ending the tour sets the time in the auth store at once, then `PATCH /api/me` stores it. If the write fails, a toast says so and the tour shows again on the next load.
- **Skipping counts as done.** Skip tour, the close button, and Escape end the tour the same way Done does. Skip tour is a text button alone at the left of every footer except the last, where Done does the same job; the "n of 20" progress sits above the title so nothing crowds it; it clicks driver.js's close button, so it shares the close path. Showing it again to someone who closed it on purpose would be a nag. Clicking the dimmed page does nothing, so a stray click cannot end it.
- **One stop per sidebar surface, then its key controls.** `TOUR_STOPS` in `apps/web/src/features/product-tour/steps.ts` lists the stops. Each stop names a sidebar item id, and the route comes from `NAV_ITEMS`, so the tour cannot point at a route the sidebar does not have. A stop's `highlights` name page controls by their `data-tour` attribute. `tourSteps` flattens stops and highlights into the step list.
- **Page controls are found by `data-tour`.** A highlight is a stable attribute on the control, not a class or text match, so restyling a page does not break the tour. The anchors are:

  | Page | `data-tour` | Control |
  | --- | --- | --- |
  | Chats | `chat-composer` | Composer pill |
  | Chats | `chat-connect-apps` | Connect your apps tray |
  | Tasks | `tasks-new` | New issue button |
  | Files & Folders | `files-upload` | Upload dropzone |
  | Workflows | `workflows-new` | New automation button |
  | Skills | `skills-add` | Add skill button, or the Browse skills and Create yours buttons in an empty library |
  | Connectors | `connectors-search` | Integration search |
  | Teams | `teams-create` | Create a Team button |

- **Navigate, then wait for the control.** Next opens the step's route, then waits up to 1.5 seconds for its element. Page data comes from route loaders or a warm cache, so a control that has not appeared by then is conditional UI, and the tour skips it in the direction of travel. A control that renders from queries declares them with `awaitsQueries`: the Connect your apps tray waits on the featured apps and the workspace connections, and Add a skill waits on the skills library. While one is fetching, the tour keeps waiting instead of skipping, then gives the control one more wait once the data lands. The Connect your apps tray hides once every featured app is connected, and Create a Team shows only to owners and admins. If the tour ends during the navigation or the wait (Skip tour, close, Escape, or unmount), the pending move is dropped instead of reopening the tour.
- **Highlighted controls cannot be used during the tour.** Clicking one would move the page out of step with the popover.
- **Phones get centered popovers for sidebar stops.** Below 768px the sidebar is a closed drawer, so sidebar stops show centered over the page they open. Page controls are visible on phones, so their steps still point at them.
- **driver.js draws the tour.** Garden themes it with the `garden-tour` popover class and semantic tokens, so it follows light and dark mode.

## Scope

In scope:

- Auto-start in the app shell for users with no `product_tour_completed_at`.
- Next and Back navigate between surface routes and their key controls.
- Done, Skip tour, the close button, and Escape record completion on the account.
- Desktop and phone layouts, light and dark themes.

Out of scope:

- Replaying the tour from a menu.
- Opening dialogs or menus during the tour, such as the New automation dialog.
- Highlights on Home, Inbox, and Agents, which have no single primary control.
- Showing the Teams › Issues child, which only admins see.
- Analytics on where users leave the tour.

## What the user sees

1. After sign-up, the shell opens a centered "Welcome to Garden" popover over a dimmed page.
2. Next opens Home and points at its sidebar item. Each Next opens the next surface, points at its sidebar item, then at its key controls, with "n of 20" progress.
3. Back returns to the previous step, opening its page if needed.
4. Skip tour, the close button, or Escape ends the tour from any step. The last stop says how to open search, and Done ends it there. It does not return after reload or on another device.
5. If saving completion fails, a toast says so. The tour stays hidden for this session and shows again on the next load.

## Where it lives

- `apps/web/src/features/product-tour/product-tour.tsx`: `ProductTour`, mounted once in `AppShell` (`apps/web/src/components/shell/app-shell.tsx`). It reads `product_tour_completed_at` from the auth store, starts driver.js from a `useSyncExternalStore` subscription, and tears it down on unmount without recording completion.
- `apps/web/src/features/product-tour/steps.ts`: `TOUR_STOPS` and `tourSteps`.
- `apps/web/src/features/product-tour/product-tour.css`: the `garden-tour` theme.
- `packages/ui/components/shell/app-sidebar.tsx`: each item row carries `data-nav-id`, which the tour targets.
- `apps/web/src/routes/api/me.ts`: `PATCH /api/me` with `{ "product_tour_completed": true }` stamps the time.
- `apps/web/src/lib/server/auth-bootstrap.ts`: returns `product_tour_completed_at` with the shell user.
- `packages/db/src/schema/users.ts`: `productTourCompletedAt` column, migration `0071`. Migration `0072` backfills existing accounts.

## Data and permissions

The tour reads the signed-in user from the auth store. It writes only that user's own `product_tour_completed_at` through `PATCH /api/me`, which requires a session and updates the session user's row. The client cannot choose the stored time.

## How to verify it

See the [product tour verification map](../../../.agents/skills/verify/features/product-tour.md). `steps.test.ts` checks that every sidebar surface appears once in order and that each page control sits on its own surface's route. `product-tour.test.tsx` checks that `product_tour_completed_at` gates the tour that Done, close, and Escape save completion while an app teardown does not, and that Skip tour shows on every step but the last and dismisses through the close button.

## Gaps and follow-up

- No replay entry point. To see the tour again, set the user's `product_tour_completed_at` back to null.
- For backfilled accounts, `product_tour_completed_at` means "do not show", not "finished the tour".
