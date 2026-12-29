import { useState } from 'react'
import { Check, Sprout, Leaf, TreeDeciduous, Trees } from 'lucide-react'
import { cn } from '@garden/ui/lib/utils'
import {
  OnboardingPage,
  PrimaryButton,
} from '@/features/onboarding/onboarding-ui'
import {
  PRICING_PLANS,
  type PlanAudience,
  type PricingPlan,
} from './pricing-plans'

const AUDIENCE_TABS: { id: PlanAudience; label: string }[] = [
  { id: 'individual', label: 'Individual' },
  { id: 'team', label: 'Teams & Enterprise' },
]

/** Invite-only preview. No plan selection starts a subscription. */
export function PricingPage() {
  const [audience, setAudience] = useState<PlanAudience>('individual')
  const plans = PRICING_PLANS.filter((plan) => plan.audience === audience)

  return (
    <OnboardingPage>
      <div className="h-dvh overflow-y-auto overscroll-y-contain">
        <div className="mx-auto flex max-w-[1440px] flex-col px-4 pt-8 pb-20 lg:px-10">
          <header className="flex items-center justify-between">
            <a
              href="/"
              className="heading-small text-text-default outline-none focus-visible:underline"
            >
              Garden
            </a>
            <a
              href="/login"
              className="body-small text-text-brand-secondary underline-offset-4 hover:underline"
            >
              Log in
            </a>
          </header>

          <main className="mt-10 flex flex-col items-center">
            <h1 className="heading-large text-center text-text-default">
              Plans and pricing
            </h1>
            <p className="mt-(--space-2) max-w-[560px] text-center body-main text-text-secondary">
              Garden is currently invite-only. All prices are in USD before tax.
            </p>

            <AudienceTabs value={audience} onChange={setAudience} />

            <div
              id="pricing-plans"
              role="tabpanel"
              aria-labelledby={`pricing-tab-${audience}`}
              className="mt-(--space-8) grid w-full gap-(--space-4) sm:grid-cols-2 xl:grid-cols-4"
            >
              {plans.map((plan, index) => (
                <PlanCard key={plan.id} plan={plan} index={index} />
              ))}
            </div>
            <div className="mt-8 w-full max-w-[760px] space-y-4 body-small text-text-secondary">
              {audience === 'team' && <TeamEstimate plans={plans} />}
              <details>
                <summary className="cursor-pointer text-text-brand-secondary">
                  How usage limits work
                </summary>
                <p className="mt-2">
                  Each AI action counts towards all applicable limits. Your
                  first action starts a five-hour window. Paid plans also have
                  weekly limits and reset monthly on your billing date. Unused
                  allowance does not roll over.
                </p>
                <p className="mt-2">
                  Multipliers compare AI allowances. A longer automation can use
                  more than a short chat, so the number of tasks varies.
                </p>
              </details>
            </div>
          </main>
        </div>
      </div>
    </OnboardingPage>
  )
}

function AudienceTabs({
  value,
  onChange,
}: {
  value: PlanAudience
  onChange: (audience: PlanAudience) => void
}) {
  return (
    <div
      role="tablist"
      aria-label="Plan type"
      className="mt-(--space-8) inline-flex rounded-pill border-[0.5px] border-border-default bg-(--ob-field) p-1"
    >
      {AUDIENCE_TABS.map((tab) => {
        const selected = tab.id === value
        return (
          <button
            key={tab.id}
            id={`pricing-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls="pricing-plans"
            onClick={() => onChange(tab.id)}
            className={cn(
              'cursor-pointer rounded-pill px-2 sm:px-4 py-2 body-small outline-none transition-colors focus-visible:ring-3 focus-visible:ring-border-brand-secondary/30',
              selected
                ? 'bg-(--ob-surface) text-text-default shadow-1'
                : 'text-text-secondary hover:text-text-default',
            )}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}

const icons = [Sprout, Leaf, TreeDeciduous, Trees]

function PlanCard({ plan, index }: { plan: PricingPlan; index: number }) {
  const Icon = icons[index] ?? Sprout
  const seats = plan.seats
  const features = seats
    ? [
        seats.min === 1
          ? `Up to ${seats.max} members`
          : `${seats.min}–${seats.max} members`,
        ...plan.features,
      ]
    : plan.features
  return (
    <section
      aria-labelledby={`plan-${plan.id}`}
      className={cn(
        // Share tracks so wrapped plan names and summaries never push one button below its neighbours.
        'row-span-6 grid grid-rows-subgrid gap-y-4 rounded-xl border-[0.5px] bg-(--ob-surface) p-5 shadow-5 lg:p-6',
        plan.highlighted
          ? 'border-border-brand-secondary bg-background-brand-tertiary'
          : 'border-border-default',
      )}
    >
      <div className="flex items-center justify-between gap-2 text-text-brand-secondary">
        <Icon aria-hidden size={36} strokeWidth={1.4} />
        {plan.badge && (
          <span className="rounded-pill border border-border-default px-3 py-1 body-small">
            {plan.badge}
          </span>
        )}
      </div>
      <div>
        <h2 id={`plan-${plan.id}`} className="heading-small text-text-default">
          {plan.name}
        </h2>
        <p className="mt-1 body-small text-text-secondary">{plan.summary}</p>
      </div>
      <p className="flex flex-col">
        <span className="heading-large text-text-default">
          {plan.price === null ? 'Custom' : `$${plan.price}`}
        </span>
        <span className="body-small text-text-secondary">{plan.priceUnit}</span>
      </p>
      <p className="body-small text-text-brand-secondary font-medium">
        {plan.usage}
      </p>
      <PrimaryButton
        className="rounded-pill disabled:text-text-secondary"
        disabled
      >
        Coming soon
      </PrimaryButton>
      <ul className="space-y-3 border-t border-border-default pt-4 body-small text-text-default">
        {features.map((feature) => (
          <li key={feature} className="flex gap-2">
            <Check
              aria-hidden
              size={16}
              className="mt-0.5 shrink-0 text-text-brand-secondary"
            />
            {feature}
          </li>
        ))}
      </ul>
    </section>
  )
}

const usd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
})

function TeamEstimate({ plans }: { plans: readonly PricingPlan[] }) {
  const [value, setValue] = useState('10')
  const count = Number(value)
  // Ten members qualify for both models. Business replaces the workspace fee and bills every seat.
  const eligible = plans.filter(
    ({ seats }) => seats && count >= seats.min && count <= seats.max,
  )
  return (
    <details>
      <summary className="cursor-pointer text-text-brand-secondary">
        Estimate monthly cost
      </summary>
      <label className="mt-3 flex items-center gap-3">
        Team members
        <input
          className="w-24 rounded-md border border-border-default bg-(--ob-field) px-3 py-2 text-text-default"
          type="number"
          min={1}
          step={1}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      <div className="my-3 space-y-1 text-text-default" aria-live="polite">
        {!Number.isSafeInteger(count) || count < 1 ? (
          <p>Enter a positive whole number of members.</p>
        ) : eligible.length === 0 ? (
          <p>For more than 150 members, explore Enterprise.</p>
        ) : (
          eligible.map(
            ({ id, name, price, seats }) =>
              price !== null && (
                <p key={id}>
                  {name} · {usd.format(price * (seats?.perSeat ? count : 1))}
                  /month
                </p>
              ),
          )
        )}
      </div>
      <p>
        Teams covers up to 10 members. At 11 members, choose a Business plan or
        contact us about Enterprise. Business charges for every seat, with no
        extra workspace fee.
      </p>
    </details>
  )
}
