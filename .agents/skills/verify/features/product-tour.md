# Product tour

1. Sign up a new account and create a workspace, or set `product_tour_completed_at` to null for an existing user and reload `/home`. Expect a centered "Welcome to Garden" popover over a dimmed page, with "1 of 20".
2. Select Next. Expect `/home` and the Home sidebar item highlighted with its popover to the right.
3. Keep selecting Next. Expect each surface to open its route (`/chats`, `/tasks`, `/files`, `/inbox`, `/workflows`, `/agents`, `/skills`, `/connectors`, `/teams`) and highlight the matching sidebar item, then its page controls: the chat composer and Connect your apps tray, New issue, the upload dropzone, New automation, Add skill, integration search, and Create a Team. Clicking a highlighted control or the dimmed page does nothing. With every featured app connected, expect the Connect your apps step to be skipped. As a workspace member, expect Create a Team to be skipped.
4. Select Back. Expect the previous route and item.
5. On the last stop, select Done. Expect the tour to close and `PATCH /api/me` to return a `product_tour_completed_at` timestamp. Reload, and open the app in another browser. Expect no tour.
6. Reset the column, reload, and select Skip tour on any stop. Expect the tour to close and not return after reload. Repeat with Escape and the close button. On the last stop, expect no Skip tour, only Done.
7. At 375px wide, expect centered popovers for sidebar stops while the page behind changes, page controls still highlighted, and no horizontal overflow.
8. Switch to dark mode. Expect the popover to use the dark surface, text, and brand button colors.
9. Block `PATCH /api/me` in devtools and finish the tour. Expect an error toast, no tour for the rest of the session, and the tour again after reload.
