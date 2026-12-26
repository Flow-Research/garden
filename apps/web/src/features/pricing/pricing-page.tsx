import { useState } from 'react'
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

/**
 * Public /pricing page. Garden is invite-only, so there is no Free plan here,
 * and checkout is not built yet: every plan's button reads "Coming soon".
 * Uses the onboarding look so it matches /login, which links here.
 */
export function PricingPage() {
  const [audience, setAudience] = useState<PlanAudience>('individual')
  const plans = PRICING_PLANS.filter((plan) => plan.audience === audience)

  return (
    <OnboardingPage>
      <div className="h-dvh overflow-y-auto overscroll-y-contain">
        <div className="mx-auto flex max-w-[1200px] flex-col px-6 pt-10 pb-20 lg:px-10">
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

          <main className="mt-16 flex flex-col items-center">
            <h1 className="heading-large text-center text-text-default">
              Plans and pricing
            </h1>
            <p className="mt-(--space-2) max-w-[560px] text-center body-main text-text-secondary">
              Every plan includes AI usage that refreshes on a schedule. Garden
              is invite-only for now; paid plans open soon.
            </p>

            <AudienceTabs value={audience} onChange={setAudience} />

            <div
              id="pricing-plans"
              role="tabpanel"
              aria-labelledby={`pricing-tab-${audience}`}
              className={cn(
                'mt-(--space-8) grid w-full gap-(--space-4) sm:grid-cols-2',
                audience === 'individual' ? 'lg:grid-cols-3' : 'lg:grid-cols-4',
              )}
            >
              {plans.map((plan) => (
                <PlanCard key={plan.id} plan={plan} />
              ))}
            </div>

            <UsageLimits plans={plans} />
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
              'cursor-pointer rounded-pill px-(--space-4) py-(--space-1) body-small outline-none transition-colors focus-visible:ring-3 focus-visible:ring-border-brand-secondary/30',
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

function PlanCard({ plan }: { plan: PricingPlan }) {
  return (
    <section
      aria-labelledby={`plan-${plan.id}`}
      className={cn(
        // Subgrid rows line up name, price, details and button across cards
        // whose summaries wrap to different heights.
        'row-span-4 grid grid-rows-subgrid gap-y-(--space-6) rounded-xl border-[0.5px] bg-(--ob-surface) p-(--space-6) shadow-5',
        plan.highlighted
          ? 'border-border-brand-secondary'
          : 'border-border-default',
      )}
    >
      <div className="flex flex-col gap-(--space-1)">
        <h2 id={`plan-${plan.id}`} className="heading-small text-text-default">
          {plan.name}
        </h2>
        <p className="body-small text-text-secondary">{plan.summary}</p>
      </div>

      <p className="flex flex-col">
        <span className="heading-large text-text-default">
          {plan.price === null ? 'Custom' : `$${plan.price}`}
        </span>
        <span className="body-small text-text-secondary">
          {plan.price === null ? 'Priced after analysis' : plan.priceUnit}
        </span>
      </p>

      <ul className="flex flex-col gap-(--space-2) body-small text-text-default">
        <li>{plan.members}</li>
        <li>{plan.monthlyAllowance}</li>
      </ul>

      <PrimaryButton disabled>Coming soon</PrimaryButton>
    </section>
  )
}

/** Five-hour, weekly and monthly limits draw on one balance together. */
function UsageLimits({ plans }: { plans: PricingPlan[] }) {
  const limited = plans.filter((plan) => plan.limits !== null)
  return (
    <section
      aria-labelledby="usage-limits"
      className="mt-(--space-11) w-full max-w-[760px]"
    >
      <h2 id="usage-limits" className="body-main-medium text-text-default">
        Usage limits
      </h2>
      <p className="mt-(--space-1) body-small text-text-secondary">
        Each AI action counts against all three limits at once. The five-hour
        window starts at your first AI action; the monthly allowance resets on
        your billing date. Unused allowance does not roll over.
      </p>
      <div className="mt-(--space-4) overflow-x-auto rounded-lg border-[0.5px] border-border-default bg-(--ob-surface)">
        <table className="w-full text-left body-small">
          <thead className="text-text-secondary">
            <tr>
              <th
                scope="col"
                className="px-(--space-4) py-(--space-2) font-normal"
              >
                Plan
              </th>
              <th
                scope="col"
                className="px-(--space-4) py-(--space-2) font-normal"
              >
                5-hour
              </th>
              <th
                scope="col"
                className="px-(--space-4) py-(--space-2) font-normal"
              >
                Weekly
              </th>
              <th
                scope="col"
                className="px-(--space-4) py-(--space-2) font-normal"
              >
                Monthly
              </th>
            </tr>
          </thead>
          <tbody className="text-text-default">
            {limited.map((plan) => (
              <tr
                key={plan.id}
                className="border-t-[0.5px] border-border-default"
              >
                <th
                  scope="row"
                  className="px-(--space-4) py-(--space-2) font-normal"
                >
                  {plan.name}
                </th>
                <td className="px-(--space-4) py-(--space-2)">
                  {plan.limits?.fiveHour}
                </td>
                <td className="px-(--space-4) py-(--space-2)">
                  {plan.limits?.weekly}
                </td>
                <td className="px-(--space-4) py-(--space-2)">
                  {plan.limits?.monthly}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-(--space-4) body-tiny text-text-secondary">
        Amounts are Garden usage credits in US dollars: included AI usage, not
        cash. Bigger tasks use more than smaller ones. Team members share the
        workspace allowance. Above 10 members, Business pricing replaces the
        Teams fee and covers every paid seat. Prices exclude tax.
      </p>
    </section>
  )
}
