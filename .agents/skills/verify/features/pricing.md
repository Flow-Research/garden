# Pricing page

Figures must match `apps/web/src/features/pricing/pricing-plans.ts` and the
Garden Pricing Model. Automated coverage:
`apps/web/src/features/pricing/pricing-page.test.tsx`.

1. Signed out, open `/login`. Expect "Plans & pricing" at the top right, next to the sign-up prompt. Select it. Expect `/pricing` with the "Plans and pricing" heading and the Individual tab selected.
2. Expect Pro ($20, $6 monthly), Max ($100, $36) and Ultra ($200, $72), and no Free plan. Expect every plan button to read "Coming soon" and be disabled.
3. Expect each card's name, price, details and button to line up with the same rows on the other cards.
4. Below the cards, expect a usage limits table with the five-hour, weekly and monthly limits of the three individual plans.
5. Select Teams & Enterprise. Expect Teams ($80 per workspace, up to 10 members), Business Standard ($20 per seat), Business Premium ($100 per seat) and Enterprise (Custom). Expect the limits table to switch to Teams and both Business plans, with no Enterprise row.
6. Open `/signup`. Expect the same "Plans & pricing" link.
7. Open `/pricing` while signed in. Expect the same page, with no redirect.
8. At 375px wide, expect the cards to stack in one column, the limits table to scroll inside its border, and no page-level horizontal overflow. On a narrow auth column, expect "Plans & pricing" and the sign-up prompt to each stay on one line.
