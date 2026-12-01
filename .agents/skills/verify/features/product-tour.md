# Product tour

1. Sign up a new account and create a workspace, or set `product_tour_completed_at` to null for an existing user and reload `/home`. Expect a centered "Welcome to Garden" popover over a dimmed page, with "1 of 12".
2. Select Next. Expect `/home` and the Home sidebar item highlighted with its popover to the right.
3. Keep selecting Next. Expect each step to open its route (`/chats`, `/tasks`, `/files`, `/inbox`, `/workflows`, `/agents`, `/skills`, `/connectors`, `/teams`) and highlight the matching sidebar item. Clicking the highlighted item or the dimmed page does nothing.
4. Select Back. Expect the previous route and item.
5. On the last stop, select Done. Expect the tour to close and `PATCH /api/me` to return `product_tour_completed_at`. Reload, then sign in from another browser. Expect no tour.
6. Reset the column, reload, and press Escape on any stop. Expect the tour to close and not return after reload. Repeat with the close button.
7. At 375px wide, expect centered popovers on each stop while the page behind changes, with no horizontal overflow.
8. Switch to dark mode. Expect the popover to use the dark surface, text, and brand button colors.
