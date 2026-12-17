import type { ComponentProps, ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  listChatMessageRatings,
  saveChatMessageRating,
} from '@/lib/api/chat-threads'
import { ChatTimeline } from './chat-timeline'

vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  useLoaderData: () => ({ user: { id: 'owner' } }),
}))
vi.mock('@/lib/api/chat-threads', () => ({
  listChatMessageRatings: vi.fn(),
  saveChatMessageRating: vi.fn(),
}))
vi.mock('@/components/ai-elements/message', () => ({
  Message: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  MessageContent: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  MessageFooter: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
}))
vi.mock('@/components/ai-elements/conversation', () => ({
  Conversation: function Conversation<T>({
    children,
    data,
    renderItem,
  }: {
    children: ReactNode
    data: T[]
    renderItem: (input: { item: T }) => ReactNode
  }) {
    return (
      <section aria-label="Chat scroller">
        {data.map((item) => renderItem({ item }))}
        {children}
      </section>
    )
  },
  ConversationScrollButton: () => null,
}))
vi.mock('./chat-message-parts', () => ({
  isInternalChatMessage: () => false,
  MessageOrderedParts: () => null,
  MessageSources: () => null,
  MessageCitations: () => null,
  stripGardenInternalDocumentContext: (text: string) => text,
}))
vi.mock('./chat-message-files', () => ({ MessageFiles: () => null }))
vi.mock('./chat-tool-activity', () => ({
  MessageToolApprovals: () => null,
  PendingAssistantActivity: () => null,
}))
vi.mock('./composer', () => ({ normalizeStatus: (status: string) => status }))

type TimelineProps = ComponentProps<typeof ChatTimeline>
type SaveResult = Awaited<ReturnType<typeof saveChatMessageRating>>

function pendingSave() {
  let resolve: (value: SaveResult) => void = () => {}
  const promise = new Promise<SaveResult>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

function setup() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  function view(thread: string, overrides: Partial<TimelineProps> = {}) {
    return (
      <QueryClientProvider client={queryClient}>
        <ChatTimeline
          sessionId={thread}
          canRateReplies
          debugMode={false}
          messages={[
            {
              id: `reply-${thread}`,
              role: 'assistant',
              parts: [{ type: 'text', text: 'Hello' }],
            },
          ]}
          error={null}
          status="ready"
          isRecovering={false}
          isStreaming={false}
          onResolveToolApproval={async () => {}}
          resolvedApprovalIds={[]}
          resolvedPermissionRequestIds={new Set()}
          resolvingToolCallIds={[]}
          {...overrides}
        />
      </QueryClientProvider>
    )
  }
  const ui = render(view('a'))
  return {
    open: (thread: string, overrides?: Partial<TimelineProps>) =>
      ui.rerender(view(thread, overrides)),
  }
}

const good = () => screen.getByRole('button', { name: 'Good response' })
const bad = () => screen.getByRole('button', { name: 'Bad response' })

describe('chat response rating controls', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(listChatMessageRatings).mockResolvedValue({ ratings: [] })
  })

  it('keeps each chat locked until its own save settles', async () => {
    const saveA = pendingSave()
    const saveB = pendingSave()
    vi.mocked(saveChatMessageRating)
      .mockReturnValueOnce(saveA.promise)
      .mockReturnValueOnce(saveB.promise)

    const { open } = setup()
    await waitFor(() => expect(good()).toBeEnabled())
    fireEvent.click(good())
    await waitFor(() => expect(good()).toBeDisabled())

    open('b')
    await waitFor(() => expect(bad()).toBeEnabled())
    fireEvent.click(bad())
    await waitFor(() => expect(saveChatMessageRating).toHaveBeenCalledTimes(2))

    open('a')
    expect(good()).toBeDisabled()
    expect(good()).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(bad())
    expect(saveChatMessageRating).toHaveBeenCalledTimes(2)

    vi.mocked(listChatMessageRatings).mockResolvedValue({
      ratings: [{ messageId: 'reply-a', rating: 'up' }],
    })
    await act(async () => saveA.resolve({ messageId: 'reply-a', rating: 'up' }))
    await waitFor(() => expect(good()).toBeEnabled())
    expect(good()).toHaveAttribute('aria-pressed', 'true')
    await act(async () =>
      saveB.resolve({ messageId: 'reply-b', rating: 'down' }),
    )
  })

  it('refreshes an existing rating when the chat is reopened', async () => {
    vi.mocked(listChatMessageRatings)
      .mockResolvedValueOnce({
        ratings: [{ messageId: 'reply-a', rating: 'up' }],
      })
      .mockResolvedValueOnce({ ratings: [] })
      .mockResolvedValueOnce({
        ratings: [{ messageId: 'reply-a', rating: 'down' }],
      })
    const { open } = setup()
    await waitFor(() => expect(good()).toHaveAttribute('aria-pressed', 'true'))
    open('b')
    await waitFor(() => expect(good()).toBeEnabled())
    open('a')
    await waitFor(() => expect(bad()).toHaveAttribute('aria-pressed', 'true'))
  })

  it('recovers other replies’ ratings after cancelling a refresh during a save', async () => {
    let refreshSignal: AbortSignal | undefined
    vi.mocked(listChatMessageRatings)
      .mockResolvedValueOnce({ ratings: [] })
      .mockResolvedValueOnce({ ratings: [] })
      .mockImplementationOnce((_thread, signal) => {
        refreshSignal = signal
        return new Promise(() => {})
      })
      .mockResolvedValueOnce({
        ratings: [
          { messageId: 'reply-a', rating: 'up' },
          { messageId: 'other-reply', rating: 'down' },
        ],
      })
    vi.mocked(saveChatMessageRating).mockResolvedValue({
      messageId: 'reply-a',
      rating: 'up',
    })
    const { open } = setup()
    await waitFor(() => expect(good()).toBeEnabled())
    open('b')
    await waitFor(() => expect(good()).toBeEnabled())
    open('a', {
      messages: [
        {
          id: 'reply-a',
          role: 'assistant',
          parts: [{ type: 'text', text: 'First' }],
        },
        {
          id: 'other-reply',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Second' }],
        },
      ],
    })
    const [firstGood] = screen.getAllByRole('button', { name: 'Good response' })
    if (!firstGood) throw new Error('Expected the first reply rating button')
    await waitFor(() => expect(refreshSignal).toBeDefined())
    fireEvent.click(firstGood)
    await waitFor(() => {
      const [, secondBad] = screen.getAllByRole('button', {
        name: 'Bad response',
      })
      expect(secondBad).toHaveAttribute('aria-pressed', 'true')
    })
    expect(firstGood).toHaveAttribute('aria-pressed', 'true')
    expect(refreshSignal?.aborted).toBe(true)
  })

  it('places the reload control outside the scroller and recovers from a failed load', async () => {
    vi.mocked(listChatMessageRatings).mockRejectedValueOnce(
      new Error('unavailable'),
    )
    setup()
    const reload = await screen.findByRole('button', {
      name: 'Reload response ratings',
    })
    expect(
      screen.getByRole('region', { name: 'Chat scroller' }),
    ).not.toContainElement(reload)
    expect(good()).toBeDisabled()
    fireEvent.click(reload)
    await waitFor(() => expect(good()).toBeEnabled())
    expect(
      screen.queryByRole('button', { name: 'Reload response ratings' }),
    ).toBeNull()
  })

  it('waits for the latest streamed or recovering reply before exposing ratings', async () => {
    const { open } = setup()
    await waitFor(() => expect(good()).toBeEnabled())
    open('a', { isStreaming: true })
    expect(screen.queryByRole('button', { name: 'Good response' })).toBeNull()
    open('a', { isRecovering: true })
    expect(screen.queryByRole('button', { name: 'Good response' })).toBeNull()
    open('a')
    expect(good()).toBeEnabled()
  })
})
