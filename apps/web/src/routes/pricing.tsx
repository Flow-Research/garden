import { createFileRoute } from '@tanstack/react-router'
import { PricingPage } from '@/features/pricing'

const PRICING_TITLE = 'Plans and pricing — Garden'
const PRICING_DESCRIPTION =
  'Garden plans for individuals, teams and enterprises, with the AI usage each one includes.'

export const Route = createFileRoute('/pricing')({
  head: () => ({
    meta: [
      { title: PRICING_TITLE },
      { name: 'description', content: PRICING_DESCRIPTION },
      { property: 'og:title', content: PRICING_TITLE },
      { property: 'og:description', content: PRICING_DESCRIPTION },
      { name: 'twitter:title', content: PRICING_TITLE },
      { name: 'twitter:description', content: PRICING_DESCRIPTION },
    ],
  }),
  component: PricingPage,
})
