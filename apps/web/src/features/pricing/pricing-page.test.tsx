import { describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PricingPage } from './pricing-page'

function checkCards(names: string[], prices: string[]) {
  const panel = screen.getByRole('tabpanel')
  expect(
    within(panel)
      .getAllByRole('heading')
      .map((h) => h.textContent),
  ).toEqual(names)
  // A currency value anywhere else on a card could expose an internal credit limit.
  expect(panel.textContent?.match(/\$[\d,.]+/g)).toEqual(prices)
  const actions = within(panel).getAllByRole('button', { name: 'Coming soon' })
  expect(actions).toHaveLength(names.length)
  for (const action of actions) expect(action).toBeDisabled()
}
describe('PricingPage', () => {
  it('shows the proposed Free tier and compares paid usage without credit amounts', () => {
    render(<PricingPage />)
    checkCards(['Free', 'Pro', 'Max', 'Ultra'], ['$0', '$20', '$100', '$200'])
    expect(screen.getByText('Proposed')).toBeInTheDocument()
    expect(screen.getByText('6× Pro monthly usage')).toBeInTheDocument()
    expect(screen.getByText('12× Pro monthly usage')).toBeInTheDocument()
    expect(screen.queryByText('Estimate monthly cost')).not.toBeInTheDocument()
  })
  it('compares shared plans and keeps checkout disabled', async () => {
    const user = userEvent.setup()
    render(<PricingPage />)
    await user.click(screen.getByRole('tab', { name: 'Teams & Enterprise' }))
    checkCards(
      ['Teams', 'Business Standard', 'Business Premium', 'Enterprise'],
      ['$80', '$25', '$125', '$20'],
    )
    expect(screen.getByText('5× Standard usage per seat')).toBeInTheDocument()
    expect(screen.getByText('Custom')).toBeInTheDocument()
    await user.click(screen.getByText('How usage limits work'))
    expect(screen.getByText(/five-hour window/)).toBeVisible()
    await user.click(screen.getByRole('tab', { name: 'Individual' }))
    expect(screen.queryByText('Estimate monthly cost')).not.toBeInTheDocument()
  })
  it('shows all eligible prices at ten and charges every Business seat without the workspace fee', async () => {
    const user = userEvent.setup()
    render(<PricingPage />)
    await user.click(screen.getByRole('tab', { name: 'Teams & Enterprise' }))
    await user.click(screen.getByText('Estimate monthly cost'))
    const input = screen.getByRole('spinbutton', { name: 'Team members' })
    async function enter(value: string) {
      await user.clear(input)
      await user.type(input, value)
    }
    expect(screen.getByText('Teams · $80/month')).toBeVisible()
    expect(screen.getByText('Business Standard · $250/month')).toBeVisible()
    expect(screen.getByText('Business Premium · $1,250/month')).toBeVisible()
    await enter('9')
    expect(screen.getAllByText(/\/month$/)).toHaveLength(1)
    await enter('11')
    expect(screen.queryByText('Teams · $80/month')).toBeNull()
    expect(screen.getByText('Business Standard · $275/month')).toBeVisible()
    expect(screen.getByText('Business Premium · $1,375/month')).toBeVisible()
    await enter('150')
    expect(screen.getByText('Business Premium · $18,750/month')).toBeVisible()
    await enter('151')
    expect(screen.getByText(/explore Enterprise/)).toBeVisible()
    for (const value of ['0', '2.5']) {
      await enter(value)
      expect(screen.getByText(/positive whole number/)).toBeVisible()
    }
  })
  it('shows annual invoices and keeps Free and Enterprise outside the discount', async () => {
    const user = userEvent.setup()
    render(<PricingPage />)
    const annual = screen.getByRole('button', { name: /Annual.*Save on Pro/ })
    expect(screen.getByRole('button', { name: 'Monthly' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await user.click(annual)
    expect(annual).toHaveAttribute('aria-pressed', 'true')
    checkCards(
      ['Free', 'Pro', 'Max', 'Ultra'],
      ['$0', '$17', '$200', '$100', '$200'],
    )
    expect(screen.getByText('$200 billed annually')).toBeVisible()
    expect(screen.getAllByText('Monthly only')).toHaveLength(2)
    expect(screen.getByText('6× Pro monthly usage')).toBeVisible()
    expect(screen.getByText('12× Pro monthly usage')).toBeVisible()
    await user.click(screen.getByRole('tab', { name: 'Teams & Enterprise' }))
    checkCards(
      ['Teams', 'Business Standard', 'Business Premium', 'Enterprise'],
      ['$65.60', '$787.20', '$20.50', '$246', '$102.50', '$1,230', '$20'],
    )
    expect(screen.getByText('Custom')).toBeVisible()
    expect(
      screen.getByText('Software only · $20/seat/month + usage'),
    ).toBeVisible()
    expect(screen.getByText('$1,230 per seat billed annually')).toBeVisible()
    await user.click(screen.getByText('Estimate annual cost'))
    const input = screen.getByRole('spinbutton', { name: 'Team members' })
    expect(
      screen.getByText('Teams · $787.20/year ($65.60/month)'),
    ).toBeVisible()
    expect(
      screen.getByText('Business Standard · $2,460/year ($205/month)'),
    ).toBeVisible()
    await user.clear(input)
    await user.type(input, '11')
    expect(screen.queryByText(/Teams ·/)).toBeNull()
    expect(
      screen.getByText('Business Standard · $2,706/year ($225.50/month)'),
    ).toBeVisible()
    expect(
      screen.getByText('Business Premium · $13,530/year ($1,127.50/month)'),
    ).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Monthly' }))
    expect(input).toHaveValue(11)
    expect(screen.getByText('Business Standard · $275/month')).toBeVisible()
    expect(screen.getByText('Software billed annually')).toBeVisible()
    expect(screen.queryByText(/per seat billed annually/)).toBeNull()
  })
  it('counts a mixed team once, preserves its mix and rejects invalid allocations', async () => {
    const user = userEvent.setup()
    render(<PricingPage />)
    await user.click(screen.getByRole('tab', { name: 'Teams & Enterprise' }))
    await user.click(screen.getByText('Estimate monthly cost'))
    const members = screen.getByRole('spinbutton', { name: 'Team members' })
    await user.clear(members)
    await user.type(members, '50')
    const premium = screen.getByRole('spinbutton', { name: 'Premium seats' })
    await user.clear(premium)
    await user.type(premium, '10')
    expect(screen.getByText('40 Standard + 10 Premium')).toBeVisible()
    expect(screen.getByText('$2,250/month')).toBeVisible()
    await user.click(screen.getByRole('button', { name: /Annual/ }))
    expect(screen.getByText('$22,140/year ($1,845/month)')).toBeVisible()
    for (const bad of ['51', '1.5', '-1']) {
      await user.clear(premium)
      await user.type(premium, bad)
      expect(
        screen.getByText('Enter a whole number from 0 to 50.'),
      ).toBeVisible()
    }
    await user.clear(premium)
    await user.type(premium, '50')
    expect(screen.getByText('0 Standard + 50 Premium')).toBeVisible()
    expect(screen.getByText('$61,500/year ($5,125/month)')).toBeVisible()
  })
})
