# Pricing page

**Status:** current

**Last updated:** 2026-12-26

## Outcome

Signed-out visitors can see Garden's paid plans and the AI usage each one
includes before they have an account. The login and sign-up screens link to it.

## Scope and non-goals

### In scope

- Public `/pricing` route with Individual and Teams & Enterprise tabs
- Plan cards: price, who it is for, monthly included usage
- Usage limits table (five-hour, weekly, monthly) for the selected tab
- "Plans & pricing" link in the top-right of `/login` and `/signup`

### Out of scope

- Checkout, Stripe, subscriptions and usage metering. Every plan button reads
  "Coming soon" and is disabled.
- The Free plan. Garden is invite-only, so Free is not offered publicly.

## User behavior

1. Visitor opens `/pricing` (directly or from the auth screens).
2. Individual tab shows Pro ($20), Max ($100) and Ultra ($200).
3. Teams & Enterprise tab shows Teams ($80 per workspace, up to 10 members),
   Business Standard ($20 per seat), Business Premium ($100 per seat) and
   Enterprise (custom quote).
4. Below the cards, a table lists each plan's five-hour, weekly and monthly
   limits, with a note that credits are included usage, not cash, and prices
   exclude tax.

## System boundary

- `apps/web/src/routes/pricing.tsx` — route and meta tags
- `apps/web/src/features/pricing/pricing-plans.ts` — plan figures (single
  source for the page)
- `apps/web/src/features/pricing/pricing-page.tsx` — page UI, onboarding theme
- `apps/web/src/features/auth/login-page.tsx` — link from the auth header

## Data and permissions

Static content; no loader, no session, no server calls.

## Known gaps

- Max/Ultra allowances ($36/$72) and Business seat allowances are working
  drafts in the pricing model. Update `pricing-plans.ts` once they are settled.
- When checkout ships, replace the disabled buttons and add the 10 → 11 member
  price-change notice the pricing model requires.

## Verification

- `apps/web/src/features/pricing/pricing-page.test.tsx`
- Manual path: `.agents/skills/verify/features/pricing.md`
