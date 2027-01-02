import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  WorkProductCard,
  WorkProductList,
  type WorkProductCardProps,
} from './work-product-card'

vi.mock('@/features/common/markdown', () => ({
  Markdown: ({ children }: { children: string }) => <p>{children}</p>,
}))

function workProduct(
  overrides: Partial<WorkProductCardProps['workProduct']>,
): WorkProductCardProps['workProduct'] {
  return {
    id: 'wp-1',
    type: 'connector_reply',
    status: 'approved',
    review_state: 'approved',
    is_primary: true,
    title: 'Reply to the bug report',
    body: 'Thanks, fixed in the next release.',
    applied_external_url: null,
    previous_versions_count: 0,
    created_at: '2026-10-20T10:00:00.000Z',
    updated_at: '2026-10-20T10:00:00.000Z',
    ...overrides,
  }
}

describe('WorkProductCard', () => {
  it('asks before posting to the connector and posts once', async () => {
    let finish: () => void = () => {}
    const onApply = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    )
    render(
      <WorkProductCard
        workProduct={workProduct({})}
        connectorId="github"
        onApply={onApply}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /apply to github/i }))
    expect(onApply).not.toHaveBeenCalled()

    const post = await screen.findByRole('button', { name: 'Post' })
    fireEvent.click(post)
    fireEvent.click(await screen.findByRole('button', { name: 'Posting…' }))
    finish()

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Posting…' })).toBeNull(),
    )
    expect(onApply).toHaveBeenCalledTimes(1)
  })

  it('disables review actions while a review is in flight', () => {
    render(
      <WorkProductCard
        workProduct={workProduct({ status: 'review', review_state: 'pending' })}
        pendingAction="approve"
        onApprove={vi.fn()}
        onRequestChanges={vi.fn()}
      />,
    )

    expect(screen.getByRole('button', { name: /approving/i })).toBeDisabled()
    expect(
      screen.getByRole('button', { name: /request changes/i }),
    ).toBeDisabled()
  })

  it('offers approve and approve-and-close as separate actions', () => {
    const onApprove = vi.fn()
    const onApproveAndClose = vi.fn()
    render(
      <WorkProductCard
        workProduct={workProduct({ status: 'review', review_state: 'pending' })}
        onApprove={onApprove}
        onApproveAndClose={onApproveAndClose}
        onRequestChanges={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(onApprove).toHaveBeenCalledTimes(1)
    expect(onApproveAndClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Approve and close' }))
    expect(onApproveAndClose).toHaveBeenCalledTimes(1)
  })

  it.each(['approved', 'applied'] as const)(
    'offers Save to Files on an unsaved %s workspace document',
    (status) => {
      const retry = vi.fn()
      render(
        <WorkProductCard
          workProduct={workProduct({ type: 'brief', status })}
          onSaveFiles={retry}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Save to Files' }))
      expect(retry).toHaveBeenCalledOnce()
    },
  )

  it('offers Update in Files when a revision already has a saved file', () => {
    const retry = vi.fn()
    render(
      <WorkProductCard
        workProduct={workProduct({
          type: 'brief',
          payload: {
            saved_file: {
              file_id: 'file-1',
              file_name: 'research-brief.md',
              folder_id: '00000000-0000-4000-8000-000000000009',
              url: '/api/brain/files/file-1/content',
              saved_by: 'user-1',
              saved_at: '2026-11-01T00:00:00.000Z',
            },
          },
        })}
        onSaveFiles={retry}
        onApprove={vi.fn()}
        onRequestChanges={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Update in Files' }))
    expect(retry).toHaveBeenCalledOnce()
    expect(
      screen.getByRole('link', { name: /research-brief\.md/ }),
    ).toHaveAttribute('href', '/api/brain/files/file-1/content')
    expect(screen.getByRole('link', { name: /word/i })).toHaveAttribute(
      'href',
      '/api/brain/files/file-1/docx',
    )
  })

  it('keeps a status region mounted and fills it while applying', () => {
    const { rerender } = render(
      <WorkProductCard
        workProduct={workProduct({ status: 'approved' })}
        connectorId="github"
      />,
    )
    expect(screen.getByRole('status')).toBeEmptyDOMElement()

    rerender(
      <WorkProductCard
        workProduct={workProduct({ status: 'applying' })}
        connectorId="github"
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'Applying to the connector…',
    )
  })
})

describe('WorkProductList Save to Files', () => {
  it('offers Save to Files only on the newest document', () => {
    render(
      <WorkProductList
        workProducts={[
          workProduct({
            id: 'new',
            type: 'brief',
            title: 'New brief',
            created_at: '2026-11-28T10:00:00.000Z',
          }),
          workProduct({
            id: 'old',
            type: 'brief',
            title: 'Old brief',
            created_at: '2026-11-27T10:00:00.000Z',
          }),
        ]}
        onSaveFiles={vi.fn()}
      />,
    )
    expect(
      screen.getAllByRole('button', { name: 'Save to Files' }),
    ).toHaveLength(1)
  })
})
