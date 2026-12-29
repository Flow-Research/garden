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
      ['$80', '$20', '$100'],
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
    expect(screen.getByText('Business Standard · $200/month')).toBeVisible()
    expect(screen.getByText('Business Premium · $1,000/month')).toBeVisible()
    await enter('9')
    expect(screen.getAllByText(/\/month$/)).toHaveLength(1)
    await enter('11')
    expect(screen.queryByText('Teams · $80/month')).toBeNull()
    expect(screen.getByText('Business Standard · $220/month')).toBeVisible()
    expect(screen.getByText('Business Premium · $1,100/month')).toBeVisible()
    await enter('150')
    expect(screen.getByText('Business Premium · $15,000/month')).toBeVisible()
    await enter('151')
    expect(screen.getByText(/explore Enterprise/)).toBeVisible()
    for (const value of ['0', '2.5']) {
      await enter(value)
      expect(screen.getByText(/positive whole number/)).toBeVisible()
    }
  })
})
