# Pricing page

Automated coverage lives in `apps/web/src/features/pricing/pricing-page.test.tsx`.

1. Signed out, follow "Plans & pricing" from both `/login` and `/signup`. Confirm that `/pricing` also opens when signed in.
2. Expect Individual first, with Free ($0, Proposed), Pro ($20), Max ($100) and Ultra ($200). Confirm 6× and 12× Pro usage on Max and Ultra.
3. Switch to Teams & Enterprise. Check Teams ($80 per workspace), Business Standard ($25 per seat), Business Premium ($125 per seat) and Enterprise (Custom).
4. For both audiences, confirm four disabled "Coming soon" buttons. Expand "How usage limits work". Only subscription prices should have dollar amounts.
5. Open "Estimate monthly cost". At 9 members expect only Teams. At 10 expect $80, $250 and $1,250. At 11 expect only $275 and $1,375. At 150 expect $3,750 and $18,750. At 151 expect Enterprise. Check empty, zero and fractional input. Switch back to Individual and confirm the estimator disappears.
6. Check both themes. At 375px expect stacked cards without horizontal scrolling. At 1440px expect four columns with aligned prices and actions.

7. Choose Annual. Expect Pro ($17 rounded, $200 upfront), Max ($100 monthly only) and Ultra ($200 monthly only). Free stays $0. Switch audiences. At 10 members compare Teams ($787.20/year), Standard ($2,460) and Premium ($12,300). At 11 members expect $2,706 and $13,530. Enterprise shows $20/seat/month plus usage for annual software access and a custom deployment quote.
8. Enter 50 members including 10 Premium. Expect 40 Standard and $22,140 upfront. Switch back to Monthly and expect $2,250 without losing the mix. Reject more Premium seats than total members.
