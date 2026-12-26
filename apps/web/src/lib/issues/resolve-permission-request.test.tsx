import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { ReactNode } from 'react'
import { ApiError } from '@/lib/api/errors'
import { inboxKeys } from '@/lib/inbox/queries'
import { useResolvePermissionRequest } from './mutations'

const resolvePermissionRequest = vi.hoisted(() => vi.fn())

vi.mock('@garden/app-state/hooks', () => ({ useWorkspaceId: () => 'ws-1' }))
vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<object>()),
  api: { resolvePermissionRequest },
}))

const failure = (status: number, message: string) =>
  new ApiError({ message, status, statusText: '' })

async function approve(error: ApiError) {
  resolvePermissionRequest.mockRejectedValueOnce(error)
  const toastError = vi.spyOn(toast, 'error')
  const queryClient = new QueryClient()
  const refresh = vi.spyOn(queryClient, 'invalidateQueries')
  const { result } = renderHook(() => useResolvePermissionRequest(null), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  })
  act(() => result.current.mutate({ id: 'request-1', approved: true }))
  await waitFor(() => expect(toastError).toHaveBeenCalled())
  return {
    message: toastError.mock.calls[0]?.[0],
    refreshedInbox: refresh.mock.calls.some(
      ([filters]) =>
        JSON.stringify(filters?.queryKey) ===
        JSON.stringify(inboxKeys.list('ws-1')),
    ),
  }
}

describe('useResolvePermissionRequest', () => {
  afterEach(() => vi.restoreAllMocks())

  it('says why a closed request was not recorded and drops its card', async () => {
    expect(await approve(failure(409, 'This request expired.'))).toEqual({
      message: 'This request expired.',
      refreshedInbox: true,
    })
  })

  it('keeps the card when the request can be retried', async () => {
    expect(await approve(failure(500, 'boom'))).toEqual({
      message: 'Failed to resolve approval',
      refreshedInbox: false,
    })
  })
})
