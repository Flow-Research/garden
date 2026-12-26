import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PricingPage } from './pricing-page'

describe('PricingPage', () => {
  it('shows the individual plans first, with no Free plan', () => {
    render(<PricingPage />)

    for (const name of ['Pro', 'Max', 'Ultra']) {
      expect(screen.getByRole('heading', { name })).toBeInTheDocument()
    }
    expect(screen.queryByRole('heading', { name: 'Free' })).toBeNull()
    expect(screen.getByText('$20')).toBeInTheDocument()
  })

  it('switches to team plans and keeps checkout disabled', async () => {
    render(<PricingPage />)

    await userEvent.click(
      screen.getByRole('tab', { name: 'Teams & Enterprise' }),
    )

    for (const name of [
      'Teams',
      'Business Standard',
      'Business Premium',
      'Enterprise',
    ]) {
      expect(screen.getByRole('heading', { name })).toBeInTheDocument()
    }
    expect(screen.queryByRole('heading', { name: 'Pro' })).toBeNull()
    const buttons = screen.getAllByRole('button', { name: 'Coming soon' })
    expect(buttons).toHaveLength(4)
    for (const button of buttons) expect(button).toBeDisabled()
  })
})
