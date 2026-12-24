import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useReviewWorkProduct } from './mutations'
import { issueKeys } from './queries'

const mocks = vi.hoisted(() => ({
  reviewWorkProduct: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: { reviewWorkProduct: mocks.reviewWorkProduct },
}))
vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }))
vi.mock('@garden/app-state/hooks', () => ({ useWorkspaceId: () => 'ws-1' }))

describe('useReviewWorkProduct', () => {
  it('refreshes the work products after a failed review so a claim conflict shows the claim', async () => {
    mocks.reviewWorkProduct.mockRejectedValueOnce(new Error('conflict'))
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    })
    const invalidate = vi
      .spyOn(queryClient, 'invalidateQueries')
      .mockResolvedValue(undefined)
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => useReviewWorkProduct('issue-1'), {
      wrapper,
    })

    act(() => {
      result.current.mutate({ id: 'wp-1', action: 'apply' })
    })

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    const invalidatedKeys = invalidate.mock.calls.map(
      ([filters]) => filters?.queryKey,
    )
    expect(invalidatedKeys).toContainEqual(issueKeys.workProducts('issue-1'))
  })
})
