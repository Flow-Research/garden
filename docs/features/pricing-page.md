# Pricing page

**Status:** Invite-only preview, 2026-12-31

## Outcome

Visitors can compare Garden subscriptions from the login and sign-up screens.
The public page describes usage in relative terms. Internal credit amounts and
provider costs belong in the pricing model and must stay out of the client bundle.

## User behavior

- Individual opens first. Free is a proposal. Pro ($20), Max ($100) and Ultra
  ($200) offer standard, 6× and 12× Pro monthly usage respectively.
- Teams ($80 per workspace) includes up to 10 members. Both Business plans
  support 10–150 members. Standard costs $25 per seat and Premium costs $125.
  Members share the allowance. Enterprise software costs $20 per seat
  per month billed annually plus usage. Custom services require a separate quote.
- Monthly is the default. Pro costs $200 upfront for a year ($17 per month
  rounded for display). Max and Ultra stay monthly only. Teams stays $80 per month ($960 annually).
  Business seats save 20% annually ($20 Standard and $100 Premium per month). Free and Enterprise are outside the toggle.
  Usage resets monthly. Preserve the billing selection across audiences.
- Mix Standard and Premium seats within one Business workspace. For 40 Standard and 10 Premium seats, the total is $2,250 monthly or $21,600 annually. Open the estimator to compare eligible subscriptions before tax.
  At 10 members all three fixed-price options apply. At 11 the Business
  options cost $275 and $1,375. The workspace fee no longer applies.
- The expandable usage note explains how the five-hour window starts, how
  overlapping limits work and why usage multipliers cannot promise task counts.

## System boundary

- `apps/web/src/routes/pricing.tsx` defines the public route and metadata.
- `apps/web/src/features/pricing/pricing-plans.ts` supplies card copy, prices
  and seat ranges to the cards and local estimator.
- `apps/web/src/features/pricing/pricing-page.tsx` uses the onboarding theme.
- `apps/web/src/features/auth/login-page.tsx` links from the auth header.

## Scope and known gaps

This page needs no session, loader or server calls. The member count stays in
the browser. Feature examples are proposed packaging. The page does not grant
access, enforce quotas, meter usage or connect to Stripe. All plan actions
remain disabled. Confirm plan terms and enforce the seat transition in billing
before enabling checkout.

## Verification

- `apps/web/src/features/pricing/pricing-page.test.tsx`
- Manual path: `.agents/skills/verify/features/pricing.md`
