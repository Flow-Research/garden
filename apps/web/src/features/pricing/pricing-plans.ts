/** Public plan copy only. Provider costs and dollar credit limits stay out of the browser bundle. */
export type PlanAudience = 'individual' | 'team'

/** Feature examples describe intended use, never permissions or billing enforcement. */
export type PricingPlan = {
  id: string
  audience: PlanAudience
  name: string
  summary: string
  price: number | null
  priceUnit: string
  usage: string
  features: readonly string[]
  badge?: string
  highlighted?: boolean
  seats?: { min: number; max: number; perSeat: boolean }
}

/** The estimator and cards share the same seat ranges and subscription prices. */
export const PRICING_PLANS: readonly PricingPlan[] = [
  {
    id: 'free',
    audience: 'individual',
    name: 'Free',
    summary: 'Try Garden with a document or a small task.',
    price: 0,
    priceUnit: 'per month',
    usage: 'Limited AI usage',
    features: [
      'Chat with a workspace agent',
      'Ask questions about files',
      'Create and track tasks',
      'Review proposed actions',
      'Explore automation templates',
    ],
    badge: 'Proposed',
  },
  {
    id: 'pro',
    audience: 'individual',
    name: 'Pro',
    summary: 'Bring your everyday tasks and documents into one place.',
    price: 20,
    priceUnit: 'per month',
    usage: 'Standard AI usage',
    features: [
      'Everything in Free',
      'Connect external tools',
      'Reuse agent skills',
      'Schedule recurring tasks',
      'Review automation history',
    ],
  },
  {
    id: 'max',
    audience: 'individual',
    name: 'Max',
    summary: 'Run recurring research and reports alongside daily work.',
    price: 100,
    priceUnit: 'per month',
    usage: '6× Pro monthly usage',
    features: [
      'Everything in Pro',
      '6× Pro’s five-hour allowance',
      '6× Pro’s weekly allowance',
      'Run more scheduled reports',
      'Review more documents',
    ],
    highlighted: true,
    badge: 'For daily research',
  },
  {
    id: 'ultra',
    audience: 'individual',
    name: 'Ultra',
    summary: 'Keep several demanding projects moving each day.',
    price: 200,
    priceUnit: 'per month',
    usage: '12× Pro monthly usage',
    features: [
      'Everything in Max',
      '2× Max’s five-hour allowance',
      '2× Max’s weekly allowance',
      'Run more recurring tasks',
      'Review more source files',
    ],
  },
  {
    id: 'teams',
    audience: 'team',
    name: 'Teams',
    summary: 'Plan work and run automations in one shared workspace.',
    price: 80,
    priceUnit: 'per workspace / month',
    usage: '5× Pro usage, shared',
    features: [
      'One flat workspace fee',
      'Shared tasks and documents',
      'Scheduled team reports',
      'Review agent actions',
    ],
    seats: { min: 1, max: 10, perSeat: false },
  },
  {
    id: 'business-standard',
    audience: 'team',
    name: 'Business Standard',
    summary: 'Give each new member a share of the team’s AI usage.',
    price: 25,
    priceUnit: 'per seat / month',
    usage: 'Pro usage per seat',
    features: [
      'All Teams tools',
      'Share usage across the team',
      'Mix Standard and Premium seats',
      'No extra workspace fee',
    ],
    seats: { min: 10, max: 150, perSeat: true },
  },
  {
    id: 'business-premium',
    audience: 'team',
    name: 'Business Premium',
    summary: 'Run frequent automations across multiple projects.',
    price: 125,
    priceUnit: 'per seat / month',
    usage: '5× Standard usage per seat',
    features: [
      'All Business Standard tools',
      'Share usage across the team',
      'Mix Standard and Premium seats',
      'Triage more bugs with AI',
    ],
    seats: { min: 10, max: 150, perSeat: true },
    highlighted: true,
    badge: 'For frequent use',
  },
  {
    id: 'enterprise',
    audience: 'team',
    name: 'Enterprise',
    summary: 'Plan a rollout around your workflows and systems.',
    price: null,
    priceUnit: 'Deployment quoted after review',
    usage: 'Software only · $20/seat/month + usage',
    features: [
      'Software billed annually',
      'Business process review',
      'Workflow and integration plan',
      'Hosting and security review',
      'Support terms agreed together',
    ],
  },
]
