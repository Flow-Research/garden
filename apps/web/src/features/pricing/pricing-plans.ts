/**
 * Garden's paid plans as shown on /pricing. Figures come from the Garden
 * Pricing Model (December 2026); Max/Ultra and Business allowances are still
 * working drafts there, so change them here when the model is settled.
 * Allowances are Garden usage credits in US dollars, not cash.
 */

export type PlanAudience = 'individual' | 'team'

export type PricingPlan = {
  id: string
  audience: PlanAudience
  name: string
  summary: string
  /** Whole dollars; `null` means a custom quote. */
  price: number | null
  priceUnit: string
  members: string
  /** Monthly included usage in credits, written for the card. */
  monthlyAllowance: string
  limits: {
    fiveHour: string
    weekly: string
    monthly: string
  } | null
  highlighted?: boolean
}

export const PRICING_PLANS: readonly PricingPlan[] = [
  {
    id: 'pro',
    audience: 'individual',
    name: 'Pro',
    summary: 'For regular individual use.',
    price: 20,
    priceUnit: 'per month',
    members: '1 person',
    monthlyAllowance: '$6 in usage credits each month',
    limits: { fiveHour: '$0.75', weekly: '$1.50', monthly: '$6' },
  },
  {
    id: 'max',
    audience: 'individual',
    name: 'Max',
    summary: "Six times Pro's monthly usage for heavier work.",
    price: 100,
    priceUnit: 'per month',
    members: '1 person',
    monthlyAllowance: '$36 in usage credits each month',
    limits: { fiveHour: '$4.50', weekly: '$9', monthly: '$36' },
    highlighted: true,
  },
  {
    id: 'ultra',
    audience: 'individual',
    name: 'Ultra',
    summary: "Double Max's usage for the most demanding work.",
    price: 200,
    priceUnit: 'per month',
    members: '1 person',
    monthlyAllowance: '$72 in usage credits each month',
    limits: { fiveHour: '$9', weekly: '$18', monthly: '$72' },
  },
  {
    id: 'teams',
    audience: 'team',
    name: 'Teams',
    summary: 'One shared workspace for a small team.',
    price: 80,
    priceUnit: 'per workspace / month',
    members: 'Up to 10 members',
    monthlyAllowance: '$30 in shared usage credits each month',
    limits: { fiveHour: '$3.75', weekly: '$7.50', monthly: '$30' },
  },
  {
    id: 'business-standard',
    audience: 'team',
    name: 'Business Standard',
    summary: 'Per-seat pricing for growing organisations.',
    price: 20,
    priceUnit: 'per seat / month',
    members: '10–150 members',
    monthlyAllowance: '$6 per seat in shared usage credits each month',
    limits: {
      fiveHour: '$0.75 × seats',
      weekly: '$1.50 × seats',
      monthly: '$6 × seats',
    },
  },
  {
    id: 'business-premium',
    audience: 'team',
    name: 'Business Premium',
    summary: 'More usage per seat for AI-heavy teams.',
    price: 100,
    priceUnit: 'per seat / month',
    members: '10–150 members',
    monthlyAllowance: '$30 per seat in shared usage credits each month',
    limits: {
      fiveHour: '$3.75 × seats',
      weekly: '$7.50 × seats',
      monthly: '$30 × seats',
    },
    highlighted: true,
  },
  {
    id: 'enterprise',
    audience: 'team',
    name: 'Enterprise',
    summary:
      'Custom workflows, hosting, security and purchasing terms, scoped with you first.',
    price: null,
    priceUnit: 'Custom quote',
    members: 'Any size',
    monthlyAllowance: 'Usage agreed in your contract',
    limits: null,
  },
]
