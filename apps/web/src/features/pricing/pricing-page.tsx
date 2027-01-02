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

// Only per-seat Business plans receive the percentage discount. Teams stays $80.
const BUSINESS_DISCOUNT = 20
const PRO_YEAR = 200

function monthlyRate(price: number, annual: boolean) {
  return annual ? (price * (100 - BUSINESS_DISCOUNT)) / 100 : price
}

const AUDIENCE_TABS: { id: PlanAudience; label: string }[] = [
  { id: 'individual', label: 'Individual' },
  { id: 'team', label: 'Teams & Enterprise' },
]

/** Invite-only preview. No plan selection starts a subscription. */
export function PricingPage() {
  const [audience, setAudience] = useState<PlanAudience>('individual')
  const [annual, setAnnual] = useState(false)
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

            <div className="mt-6 flex flex-wrap items-center justify-center gap-3 sm:gap-6">
              <AudienceTabs value={audience} onChange={setAudience} />
              <div
                role="group"
                aria-label="Billing frequency"
                className="inline-flex rounded-pill border-[0.5px] border-border-default bg-(--ob-field) p-1"
              >
                {['Monthly', 'Annual'].map((label) => {
                  const yearly = label === 'Annual'
                  return (
                    <button
                      key={label}
                      type="button"
                      aria-pressed={annual === yearly}
                      onClick={() => setAnnual(yearly)}
                      className={cn(
                        'cursor-pointer rounded-pill px-3 py-2 body-small focus-visible:ring-3 focus-visible:ring-border-brand-secondary',
                        annual === yearly
                          ? 'bg-(--ob-surface) text-text-default shadow-1'
                          : 'text-text-secondary hover:text-text-default',
                      )}
                    >
                      {label}
                      {yearly && (
                        <span className="ml-2 font-medium text-text-brand-secondary">
                          {audience === 'team'
                            ? `Save ${BUSINESS_DISCOUNT}% on Business`
                            : 'Save on Pro'}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>

            <div
              id="pricing-plans"
              role="tabpanel"
              aria-labelledby={`pricing-tab-${audience}`}
              className="mt-(--space-8) grid w-full gap-(--space-4) sm:grid-cols-2 xl:grid-cols-4"
            >
              {plans.map((plan, index) => (
                <PlanCard
                  key={plan.id}
                  plan={plan}
                  index={index}
                  annual={annual}
                />
              ))}
            </div>
            <div className="mt-8 w-full max-w-[760px] space-y-4 body-small text-text-secondary">
              {audience === 'team' && (
                <TeamEstimate plans={plans} annual={annual} />
              )}
              <details>
                <summary className="cursor-pointer text-text-brand-secondary">
                  How usage limits work
                </summary>
                <p className="mt-2">
                  Each AI action counts towards all applicable limits. Your
                  first action starts a five-hour window. Paid plans also have
                  weekly limits. Your allowance resets every month, even when
                  you pay annually. Unused allowance does not roll over.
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
      className="inline-flex rounded-pill border-[0.5px] border-border-default bg-(--ob-field) p-1"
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

function PlanCard({
  plan,
  index,
  annual,
}: {
  plan: PricingPlan
  index: number
  annual: boolean
}) {
  const Icon = icons[index] ?? Sprout
  // Pro has a fixed annual invoice. Never multiply its rounded display price by 12.
  const monthlyOnly = plan.id === 'max' || plan.id === 'ultra'
  const yearlyPro = annual && plan.id === 'pro'
  const rate = yearlyPro
    ? Math.round(PRO_YEAR / 12)
    : plan.price === null
      ? null
      : monthlyRate(plan.price, annual && !!plan.seats?.perSeat)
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
          {rate === null ? 'Custom' : formatUSD(rate)}
        </span>
        <span className="body-small text-text-secondary">{plan.priceUnit}</span>
        {annual && monthlyOnly && (
          <span className="mt-1 body-small text-text-default">
            Monthly only
          </span>
        )}
        {annual && !monthlyOnly && rate !== null && rate > 0 && (
          <span className="mt-1 body-small text-text-default">
            {formatUSD(yearlyPro ? PRO_YEAR : rate * 12)}
            {seats?.perSeat ? ' per seat' : ''} billed annually
          </span>
        )}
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
  maximumFractionDigits: 2,
  minimumFractionDigits: 2,
})

const wholeUSD = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
})

function formatUSD(amount: number) {
  return (Number.isInteger(amount) ? wholeUSD : usd).format(amount)
}

function estimateLabel(total: number, annual: boolean, perSeat = true) {
  const rate = monthlyRate(total, annual && perSeat)
  return annual
    ? `${formatUSD(rate * 12)}/year (${formatUSD(rate)}/month)`
    : `${formatUSD(total)}/month`
}

function TeamEstimate({
  plans,
  annual,
}: {
  annual: boolean
  plans: readonly PricingPlan[]
}) {
  const [value, setValue] = useState('10')
  const [premiumValue, setPremiumValue] = useState('0')
  const count = Number(value)
  const premium = Number(premiumValue)
  // Ten members qualify for both models. Business replaces the workspace fee and bills every seat.
  const eligible = plans.filter(
    ({ seats }) => seats && count >= seats.min && count <= seats.max,
  )
  // Premium seats are included in the headcount. The remaining seats are Standard.
  const standardRate = eligible.find(
    (plan) => plan.id === 'business-standard',
  )?.price
  const premiumRate = eligible.find(
    (plan) => plan.id === 'business-premium',
  )?.price
  const validMix =
    premiumValue !== '' &&
    Number.isInteger(premium) &&
    premium >= 0 &&
    premium <= count
  return (
    <details>
      <summary className="cursor-pointer text-text-brand-secondary">
        {annual ? 'Estimate annual cost' : 'Estimate monthly cost'}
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
      {Number.isInteger(count) &&
        standardRate != null &&
        premiumRate != null && (
          <div className="my-4 rounded-xl border border-border-default bg-(--ob-surface) p-4">
            <label className="flex items-center gap-3">
              Premium seats
              <input
                type="number"
                min={0}
                max={count}
                step={1}
                aria-invalid={!validMix}
                value={premiumValue}
                onChange={(event) => setPremiumValue(event.target.value)}
                className="w-24 rounded-md border border-border-default bg-(--ob-field) px-3 py-2 text-text-default"
              />
            </label>
            <div aria-live="polite" className="mt-3">
              {validMix ? (
                <>
                  <p>
                    {count - premium} Standard + {premium} Premium
                  </p>
                  <p className="text-text-brand-secondary font-medium">
                    {estimateLabel(
                      (count - premium) * standardRate + premium * premiumRate,
                      annual,
                    )}
                  </p>
                </>
              ) : (
                <p>Enter a whole number from 0 to {count}.</p>
              )}
            </div>
          </div>
        )}
      <div className="my-3 space-y-1 text-text-default" aria-live="polite">
        {!Number.isSafeInteger(count) || count < 1 ? (
          <p>Enter a positive whole number of members.</p>
        ) : eligible.length === 0 ? (
          <p>For more than 150 members, explore Enterprise.</p>
        ) : (
          <>
            {eligible.length > 1 && <p>Compare single-plan prices</p>}
            {eligible.map(
              ({ id, name, price, seats }) =>
                price !== null && (
                  <p key={id}>
                    {name} ·{' '}
                    {estimateLabel(
                      price * (seats?.perSeat ? count : 1),
                      annual,
                      !!seats?.perSeat,
                    )}
                  </p>
                ),
            )}
          </>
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
