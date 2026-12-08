import { ApiError } from '@/lib/api/errors'
import { describe, expect, it } from 'vitest'
import type { ChatUiMessage } from '../chat-runtime-provider'
import {
  buildMessageRenderModel,
  decideAnalysisRunId,
  decideAnalysisCardView,
  decideAnalysisStepView,
  decideFileKind,
  formatElapsed,
  extractMcpFailure,
  getToolActivityItem,
  isInternalChatMessage,
  productToolLabel,
} from './chat-message-model'

describe('chat integration tool presentation', () => {
  it('uses a connector-neutral label for analysis', () => {
    expect(
      productToolLabel('tool_executor_execute', {
        code: 'await tools.decide.user.decide.analyze({ data })',
      }),
    ).toBe('Analyzing the data')
    expect(
      productToolLabel('tool_executor_decide_analyze', {
        question: 'Analyze this file.',
      }),
    ).toBe('Analyzing your data')
  })

  it('shows the exact MCP error and failure stage', () => {
    expect(
      extractMcpFailure({
        isError: true,
        structuredContent: {
          status: 'error',
          failureStage: 'transport_timeout',
          error: 'Decide analysis timed out after four minutes.',
        },
      }),
    ).toEqual({
      message: 'Decide analysis timed out after four minutes.',
      stage: 'transport_timeout',
    })
  })

  it('preserves status and MCP code for the error detail', () => {
    expect(
      extractMcpFailure({
        isError: true,
        structuredContent: {
          status: 'error',
          failureStage: 'mcp_handoff',
          error: { message: 'MCP tool call failed for whoami.' },
          details: { status: 502, mcpCode: -32603 },
        },
      }),
    ).toEqual({
      message: 'MCP tool call failed for whoami.',
      stage: 'mcp_handoff',
      status: 502,
      mcpCode: -32603,
    })
  })

  it('preserves multiple text blocks, including generated report links', () => {
    expect(
      extractMcpFailure({
        isError: true,
        content: [
          { type: 'text', text: 'Analysis failed.' },
          { type: 'text', text: 'Report: https://example.com/report.xlsx' },
        ],
      }),
    ).toEqual({
      message: 'Analysis failed.\nReport: https://example.com/report.xlsx',
      stage: undefined,
    })
  })

  it('leaves a completed object error return value as normal data', () => {
    expect(
      extractMcpFailure({
        structuredContent: {
          status: 'completed',
          result: {
            ok: false,
            error: { code: 'channel_not_found' },
          },
        },
      }),
    ).toBeNull()
  })

  it('ignores ok:false in a completed Executor return value', () => {
    expect(
      extractMcpFailure(
        { ok: false, error: 'not_in_channel' },
        'tool_executor_execute',
      ),
    ).toBeNull()
  })

  it('needs an error flag before a plain outcome is a failure', () => {
    // A successful tool result may carry `userMessage` for its own copy, so the
    // runtime envelope flag is what marks the call as failed.
    expect(
      extractMcpFailure({
        structuredContent: {
          userMessage: "Couldn't use Slack.",
        },
      }),
    ).toBeNull()
    expect(
      extractMcpFailure({
        isError: true,
        structuredContent: {
          status: 'error',
          userMessage: "Couldn't use Slack.",
        },
      }),
    ).toEqual({
      message: 'The integration returned an error.',
      stage: undefined,
      userMessage: "Couldn't use Slack.",
    })
  })

  it('reads the plain-language outcome alongside the raw error', () => {
    expect(
      extractMcpFailure({
        isError: true,
        structuredContent: {
          status: 'error',
          failureStage: 'mcp_handoff',
          userMessage: "Couldn't create calendar event.",
          error: {
            message: 'insert.typeScriptDefinitions?.slice is not a function',
          },
        },
      }),
    ).toEqual({
      message: 'insert.typeScriptDefinitions?.slice is not a function',
      stage: 'mcp_handoff',
      userMessage: "Couldn't create calendar event.",
    })
  })
})

describe('failed tool activity', () => {
  const rawError = 'insert.typeScriptDefinitions?.slice is not a function'
  const part: ChatUiMessage['parts'][number] = {
    type: 'tool-tool_executor_execute',
    toolCallId: 'call_calendar',
    state: 'output-available',
    input: {
      code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
    },
    output: {
      isError: true,
      content: [{ type: 'text', text: "Couldn't create calendar event." }],
      structuredContent: {
        status: 'error',
        failureStage: 'mcp_handoff',
        userMessage: "Couldn't create calendar event.",
        error: { message: rawError },
        details: { status: 502, mcpCode: -32603 },
      },
    },
  }

  it('names the failed action in the expanded activity without raw errors', () => {
    const item = getToolActivityItem({
      debugMode: false,
      index: 0,
      messageId: 'm1',
      part,
    })

    expect(item?.label).toBe("Couldn't create calendar event.")
    expect(item?.detail).toBeNull()
    expect(item?.tone).toBe('error')
    const visible = `${item?.label} ${item?.detail ?? ''}`
    expect(visible).not.toContain(rawError)
    expect(visible).not.toContain('mcp_handoff')
  })

  it('keeps the raw error and stage in debug mode', () => {
    const item = getToolActivityItem({
      debugMode: true,
      index: 0,
      messageId: 'm1',
      part,
    })

    expect(item?.label).toBe('tool_executor_execute')
    expect(item?.detail).toContain(rawError)
    expect(item?.detail).toContain('mcp_handoff')
    expect(item?.detail).toContain('status 502')
    expect(item?.detail).toContain('MCP code -32603')
  })

  it('never shows a legacy raw-only error in normal mode', () => {
    const legacy: ChatUiMessage['parts'][number] = {
      ...part,
      output: {
        isError: true,
        structuredContent: {
          status: 'error',
          failureStage: 'mcp_handoff',
          error: { message: rawError },
        },
      },
    }
    const item = getToolActivityItem({
      debugMode: false,
      index: 0,
      messageId: 'm1',
      part: legacy,
    })

    expect(item?.label).toBe("Couldn't create calendar event.")
    expect(item?.detail).toBeNull()
    expect(`${item?.label} ${item?.detail ?? ''}`).not.toContain(rawError)
  })

  it('names the failed action when a tool call has no MCP envelope', () => {
    const partWithoutEnvelope: ChatUiMessage['parts'][number] = {
      type: 'tool-readDocument',
      toolCallId: 'call_read',
      state: 'output-error',
      input: { document_id: 'doc-1' },
      errorText: rawError,
    }
    const item = getToolActivityItem({
      debugMode: false,
      index: 0,
      messageId: 'm1',
      part: partWithoutEnvelope,
    })
    const debugItem = getToolActivityItem({
      debugMode: true,
      index: 0,
      messageId: 'm1',
      part: partWithoutEnvelope,
    })

    expect(item?.label).toBe("Couldn't read the document.")
    expect(item?.detail).toBeNull()
    expect(`${item?.label} ${item?.detail ?? ''}`).not.toContain(rawError)
    expect(debugItem?.detail).toContain(rawError)
  })

  it('shows a policy denial reason instead of a broken-connection label', () => {
    const denial: ChatUiMessage['parts'][number] = {
      type: 'tool-tool_executor_execute',
      toolCallId: 'call_denied',
      state: 'output-error',
      input: {
        code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
      },
      errorText:
        'The google-calendar connector is turned off by Acme Team policy.',
    }
    const item = getToolActivityItem({
      debugMode: false,
      index: 0,
      messageId: 'm1',
      part: denial,
    })
    const debugItem = getToolActivityItem({
      debugMode: true,
      index: 0,
      messageId: 'm1',
      part: denial,
    })

    expect(item?.label).toBe(
      'The google-calendar connector is turned off by Acme Team policy.',
    )
    expect(item?.tone).toBe('error')
    expect(debugItem?.detail).toContain('Acme Team policy')
  })

  it('still hides a raw exception behind the generic failed-action label', () => {
    const exception: ChatUiMessage['parts'][number] = {
      type: 'tool-tool_executor_execute',
      toolCallId: 'call_exception',
      state: 'output-error',
      input: {
        code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
      },
      errorText: rawError,
    }
    const item = getToolActivityItem({
      debugMode: false,
      index: 0,
      messageId: 'm1',
      part: exception,
    })

    expect(item?.label).toBe("Couldn't create calendar event.")
    expect(`${item?.label} ${item?.detail ?? ''}`).not.toContain(rawError)
  })

  it('keeps native tool identifiers out of failure labels', () => {
    const partWithNativeFailure: ChatUiMessage['parts'][number] = {
      type: 'tool-brain_search',
      toolCallId: 'call_brain',
      state: 'output-available',
      input: { query: 'protocol' },
      output: { ok: false, error: 'index unavailable' },
    }
    const item = getToolActivityItem({
      debugMode: false,
      index: 0,
      messageId: 'm1',
      part: partWithNativeFailure,
    })

    expect(item?.label).toBe("Couldn't complete that Brain action.")
    expect(`${item?.label} ${item?.detail ?? ''}`).not.toContain('brain_search')
  })
})

describe('background Decide analysis', () => {
  const RUN_ID = '2f9d1c66-9b5e-4c8e-9a51-0c7a3c3d7e10'
  const handoff = {
    id: `decide-analysis:${RUN_ID}:attempt:1`,
    role: 'user',
    metadata: { garden: { kind: 'decide_analysis_result', runId: RUN_ID } },
    parts: [{ type: 'text', text: 'Decide finished the analysis.' }],
  } as ChatUiMessage

  it('hides the internal result hand-off from the timeline', () => {
    const userAsk = {
      id: 'u1',
      role: 'user',
      parts: [{ type: 'text', text: 'Analyze revenue.' }],
    } as ChatUiMessage

    expect(isInternalChatMessage(handoff)).toBe(true)
    expect(isInternalChatMessage(userAsk)).toBe(false)
  })

  it('reads the run to poll from the analyze start result', () => {
    const output = {
      content: [{ type: 'text', text: 'The analysis is running.' }],
      structuredContent: { status: 'queued', run_id: RUN_ID },
    }

    expect(decideAnalysisRunId('tool_executor_decide_analyze', output)).toBe(
      RUN_ID,
    )
    expect(decideAnalysisRunId('tool_executor_execute', output)).toBeNull()
  })

  it('shows live progress and a cancel action until the run settles', () => {
    expect(decideAnalysisStepView('running', 'Reviewing revenue.')).toEqual({
      label: 'Analyzing your data…',
      detail: 'Reviewing revenue.',
      active: true,
      canCancel: true,
    })
    expect(decideAnalysisStepView('completed', 'ignored').label).toBe(
      'Analysis complete',
    )
    expect(decideAnalysisStepView('failed', null).label).toBe('Analysis failed')
    expect(decideAnalysisStepView('unavailable', null)).toEqual({
      label: 'Analysis failed',
      detail:
        'Garden could not load this analysis. Ask again to start a new one.',
      active: false,
      canCancel: false,
    })
    expect(decideAnalysisStepView('cancelled', null)).toMatchObject({
      label: 'Analysis cancelled',
      active: false,
      canCancel: false,
    })
  })
})

describe('Decide run in the message render model', () => {
  const RUN_ID = '2f9d1c66-9b5e-4c8e-9a51-0c7a3c3d7e10'
  const message = {
    id: 'a1',
    role: 'assistant',
    parts: [
      {
        type: 'tool-readDocument',
        toolCallId: 'call_read',
        state: 'output-available',
        input: { document_id: 'doc-1' },
        output: { ok: true },
      },
      {
        type: 'tool-tool_executor_decide_analyze',
        toolCallId: 'call_decide',
        state: 'output-available',
        input: { question: 'What drove revenue?' },
        output: {
          content: [{ type: 'text', text: 'The analysis is running.' }],
          structuredContent: { status: 'queued', run_id: RUN_ID },
        },
      },
    ],
  } as unknown as ChatUiMessage

  it('renders the run as its own card outside the collapsed work group', () => {
    const nodes = buildMessageRenderModel(message, { debugMode: false })

    expect(nodes.map((node) => node.kind)).toEqual(['work', 'decide'])
    const [work, decide] = nodes
    expect(work?.kind === 'work' && work.stepCount).toBe(1)
    expect(
      work?.kind === 'work' && work.entries.some((entry) => entry.decideRunId),
    ).toBe(false)
    expect(decide?.kind === 'decide' && decide.runId).toBe(RUN_ID)
  })
})

describe('Decide card helpers', () => {
  it('formats elapsed time the way a person reads it', () => {
    expect(formatElapsed(4_200)).toBe('4s')
    expect(formatElapsed(65_000)).toBe('1m 05s')
    expect(formatElapsed(-10)).toBe('0s')
  })

  it('previews images and labels other files by type', () => {
    expect(decideFileKind('chart.PNG')).toBe('image')
    expect(decideFileKind('photo.jpeg')).toBe('image')
    expect(decideFileKind('revenue.xlsx')).toBe('spreadsheet')
    expect(decideFileKind('rows.csv')).toBe('spreadsheet')
    expect(decideFileKind('report.pdf')).toBe('document')
    expect(decideFileKind('bundle.zip')).toBe('file')
  })
})

describe('Decide analysis card after a failed request', () => {
  const running = {
    status: 'running',
    progressMessage: null,
    failureMessage: null,
    isLongRun: false,
  } as const

  it('settles as failed when the run cannot be loaded', () => {
    expect(
      decideAnalysisCardView({
        ...running,
        loadFailed: true,
        cancelError: null,
      }),
    ).toMatchObject({ label: 'Analysis failed', active: false })
  })

  it('stops the spinner when Cancel finds no run', () => {
    expect(
      decideAnalysisCardView({
        ...running,
        loadFailed: false,
        cancelError: new ApiError({
          message: 'Not found',
          status: 404,
          statusText: 'Not Found',
        }),
      }),
    ).toMatchObject({
      label: 'Analysis failed',
      active: false,
      canCancel: false,
    })
  })

  it('keeps the run live and says Cancel failed on any other error', () => {
    expect(
      decideAnalysisCardView({
        ...running,
        loadFailed: false,
        cancelError: new ApiError({
          message: 'Boom',
          status: 500,
          statusText: 'Server Error',
        }),
      }),
    ).toMatchObject({
      label: 'Analyzing your data…',
      detail: 'Garden could not cancel this analysis. Try again.',
      active: true,
      canCancel: true,
    })
  })
})

describe('Decide analysis card when the run failed', () => {
  const failed = {
    status: 'failed',
    progressMessage: null,
    isLongRun: false,
    loadFailed: false,
    cancelError: null,
  } as const

  it('shows the reason the run stored', () => {
    expect(
      decideAnalysisCardView({
        ...failed,
        failureMessage:
          'Decide did not finish within 1 hour, so Garden stopped waiting. Ask a narrower question to retry.',
      }).detail,
    ).toBe(
      'Decide did not finish within 1 hour, so Garden stopped waiting. Ask a narrower question to retry.',
    )
  })

  it('shows no detail when the run stored no reason', () => {
    expect(
      decideAnalysisCardView({ ...failed, failureMessage: null }).detail,
    ).toBeNull()
  })
})

describe('Decide analysis card on a long run', () => {
  const running = {
    status: 'running',
    progressMessage: null,
    failureMessage: null,
    loadFailed: false,
    cancelError: null,
  } as const

  it('says the work continues in the background past the long-run mark', () => {
    expect(
      decideAnalysisCardView({ ...running, isLongRun: true }),
    ).toMatchObject({
      label: 'Analyzing your data…',
      detail:
        "Still working in the background. You can leave this chat; the answer will appear here when it's ready.",
      active: true,
      canCancel: true,
    })
  })

  it('keeps a quiet spinner before the mark', () => {
    expect(
      decideAnalysisCardView({ ...running, isLongRun: false }).detail,
    ).toBeNull()
  })

  it('prefers Decide progress over the background note', () => {
    expect(
      decideAnalysisCardView({
        ...running,
        isLongRun: true,
        progressMessage: 'Building the report.',
      }).detail,
    ).toBe('Building the report.')
  })
})
