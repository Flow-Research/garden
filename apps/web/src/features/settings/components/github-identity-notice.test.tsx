import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useNavigate,
} from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { GithubIdentityNotice } from './github-identity-notice'

function HomeWithNotice() {
  const navigate = useNavigate()
  return (
    <GithubIdentityNotice
      outcome="linked"
      onDismiss={() =>
        void navigate({ to: '/home', search: {}, replace: true })
      }
    />
  )
}

function renderAtHome() {
  const root = createRootRoute({ component: Outlet })
  const home = createRoute({
    getParentRoute: () => root,
    path: '/home',
    component: HomeWithNotice,
  })
  const profile = createRoute({
    getParentRoute: () => root,
    path: '/settings/profile',
    component: () => <h1>Profile settings</h1>,
  })
  const history = createMemoryHistory({
    initialEntries: ['/home?github_identity=linked'],
  })
  const router = createRouter({
    routeTree: root.addChildren([home, profile]),
    history,
  })
  render(<RouterProvider router={router} />)
  return { router, history }
}

describe('GithubIdentityNotice', () => {
  it('opens profile settings and leaves Home without the outcome param', async () => {
    const { router, history } = renderAtHome()

    fireEvent.click(await screen.findByRole('link', { name: 'Open settings' }))

    expect(
      await screen.findByRole('heading', { name: 'Profile settings' }),
    ).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/settings/profile')

    history.back()
    await waitFor(() => expect(router.state.location.pathname).toBe('/home'))
    expect(router.state.location.searchStr).toBe('')
  })
})
