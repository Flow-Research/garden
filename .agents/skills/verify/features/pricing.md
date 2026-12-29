# Pricing page

Automated coverage lives in `apps/web/src/features/pricing/pricing-page.test.tsx`.

1. Signed out, follow "Plans & pricing" from both `/login` and `/signup`. Confirm that `/pricing` also opens when signed in.
2. Expect Individual first, with Free ($0, Proposed), Pro ($20), Max ($100) and Ultra ($200). Confirm 6× and 12× Pro usage on Max and Ultra.
3. Switch to Teams & Enterprise. Check Teams ($80 per workspace), Business Standard ($20 per seat), Business Premium ($100 per seat) and Enterprise (Custom).
4. For both audiences, confirm four disabled "Coming soon" buttons. Expand "How usage limits work". Only subscription prices should have dollar amounts.
5. Open "Estimate monthly cost". At 9 members expect only Teams. At 10 expect $80, $200 and $1,000. At 11 expect only $220 and $1,100. At 150 expect $3,000 and $15,000. At 151 expect Enterprise. Check empty, zero and fractional input. Switch back to Individual and confirm the estimator disappears.
6. Check both themes. At 375px expect stacked cards without horizontal scrolling. At 1440px expect four columns with aligned prices and actions.
