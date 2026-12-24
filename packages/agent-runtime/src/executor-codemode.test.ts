import { describe, expect, it } from 'vitest'
import {
  executorFailureModelOutput,
  extractExecutorToolFailure,
  extractExecutorToolRefs,
  extractExecutorToolRefsFromInput,
  mentionsUnparsedExecutorTools,
} from './executor-codemode'

describe('extractExecutorToolRefs', () => {
  it('extracts dotted discovery tool names', () => {
    expect(
      extractExecutorToolRefs(
        'const t = await tools.google_gmail.user.gmail.gmail.users.messages.list({ userId: "me" })',
      ),
    ).toEqual([
      {
        executorSlug: 'google_gmail',
        owner: 'user',
        connection: 'gmail',
        tool: 'gmail.users.messages.list',
      },
    ])
  })

  it('dedupes repeated calls and collects multiple refs', () => {
    const code = [
      'await tools.google_gmail.user.gmail.gmail.users.messages.list({})',
      'await tools.google_gmail.user.gmail.gmail.users.messages.list({})',
      'await tools.slack.user.work.slack_conversations_list({})',
    ].join('\n')
    expect(extractExecutorToolRefs(code)).toEqual([
      {
        executorSlug: 'google_gmail',
        owner: 'user',
        connection: 'gmail',
        tool: 'gmail.users.messages.list',
      },
      {
        executorSlug: 'slack',
        owner: 'user',
        connection: 'work',
        tool: 'slack_conversations_list',
      },
    ])
  })

  it('returns empty for non-string input and unmatched code', () => {
    expect(extractExecutorToolRefs(undefined)).toEqual([])
    expect(extractExecutorToolRefs('const x = 1')).toEqual([])
    expect(extractExecutorToolRefs('tools.search("gmail invoice")')).toEqual([])
  })

  it('extracts from tool input objects', () => {
    expect(
      extractExecutorToolRefsFromInput({
        code: 'await tools.google_drive.user.docs.drive.files.list({})',
      }),
    ).toEqual([
      {
        executorSlug: 'google_drive',
        owner: 'user',
        connection: 'docs',
        tool: 'drive.files.list',
      },
    ])
    expect(extractExecutorToolRefsFromInput(null)).toEqual([])
  })

  it('uses executable code after comments are removed', () => {
    expect(
      extractExecutorToolRefsFromInput({
        code: '// tools.slack.user.work.slack_conversations_list({})\nawait tools.google_drive.user.docs.drive.files.list({})',
      }),
    ).toEqual([
      {
        executorSlug: 'google_drive',
        owner: 'user',
        connection: 'docs',
        tool: 'drive.files.list',
      },
    ])
  })

  it('extracts double-quoted discovery paths before serialization', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          isError: true,
          structuredContent: {
            status: 'error',
            error: {
              message: 'insert.typeScriptDefinitions?.slice is not a function',
            },
          },
        },
        toolName: 'executor_execute',
        toolInput: {
          code: `await tools.describe.tool({ path: "google_calendar.user.calendar.calendar.events.insert" })`,
        },
      }),
    ).toMatchObject({
      userMessage: "Couldn't create calendar event.",
    })
  })

  it('keeps discovery paths out of execution approval input refs', () => {
    expect(
      extractExecutorToolRefsFromInput({
        code: `await tools.describe.tool({ path: "google_calendar.user.calendar.calendar.events.insert" })`,
      }),
    ).toEqual([])
  })

  it('flags tool mentions without parseable references', () => {
    expect(
      mentionsUnparsedExecutorTools(
        'return tools.google_gmail.search_messages(query="in:inbox")',
      ),
    ).toBe(true)
    expect(
      mentionsUnparsedExecutorTools(
        'await tools.google_gmail.user.gmail.gmail.users.messages.list({})',
      ),
    ).toBe(false)
    // A describe path names a tool to inspect, not one to run, so it cannot
    // stand in for a parsed execution.
    expect(
      mentionsUnparsedExecutorTools(
        `await tools.describe.tool({ path: "google_calendar.user.calendar.calendar.events.insert" })`,
      ),
    ).toBe(true)
    expect(mentionsUnparsedExecutorTools('const x = 1')).toBe(false)
    expect(mentionsUnparsedExecutorTools(null)).toBe(false)
  })

  it('ignores tool mentions inside strings and comments', () => {
    // Query values and copy may contain the word "tools" without an access.
    expect(
      mentionsUnparsedExecutorTools(
        'await tools.google_gmail.user.gmail.gmail.users.messages.list({userId:"me",q:"tools"})',
      ),
    ).toBe(false)
    expect(
      mentionsUnparsedExecutorTools(
        'const note = "call tools.google_gmail.user.gmail.gmail.users.messages.list({})"\nconst x = 1',
      ),
    ).toBe(false)
    expect(
      mentionsUnparsedExecutorTools(
        "// tools.describe.tool({ path: 'x' })\nconst x = 1",
      ),
    ).toBe(false)
    expect(
      mentionsUnparsedExecutorTools('/* tools.google_gmail */ const x = 1'),
    ).toBe(false)
    expect(
      mentionsUnparsedExecutorTools(
        'const message = `run tools.google_gmail for me`\nconst x = 1',
      ),
    ).toBe(false)
  })

  it('still flags an unparsed access inside a template expression', () => {
    expect(
      mentionsUnparsedExecutorTools(
        'const result = `value: ${tools["google_gmail"]["user"].gmail.gmail.users.messages.list({})}`',
      ),
    ).toBe(true)
  })

  it('does not let a regex literal hide an unparsed access', () => {
    // The quote inside the regex would otherwise start string mode and swallow
    // the `tools` identifier that follows it on the same line.
    expect(
      mentionsUnparsedExecutorTools(
        "const quote = /'/; await tools['google_gmail'].user.gmail.gmail.users.messages.send({})",
      ),
    ).toBe(true)
  })

  it('does not mistake division for a regex literal', () => {
    expect(
      mentionsUnparsedExecutorTools(
        'const ratio = total / count; await tools.google_gmail.user.gmail.gmail.users.messages.list({})',
      ),
    ).toBe(false)
  })

  it('keeps calls that follow a division visible to the policy check', () => {
    const calls = [
      'await tools.google_gmail.user.gmail.gmail.users.messages.send({})',
      'const half = total / 2',
      'await tools.google_drive.user.drive.drive.files.list({})',
    ].join('; ')
    for (const dividend of [
      '"6"',
      "'6'",
      '`6`',
      '`${six}`',
      'i++',
      '{}',
      '(a + b)',
      'result.return',
    ]) {
      const code = `const ratio = ${dividend} / 2; ${calls}`
      for (const input of [code, { code }]) {
        expect(
          extractExecutorToolRefsFromInput(input).map((ref) => ref.tool),
          dividend,
        ).toEqual(['gmail.users.messages.send', 'drive.files.list'])
        expect(mentionsUnparsedExecutorTools(input), dividend).toBe(false)
      }
    }
  })

  it('keeps calls between two regex literals that hold a quote', () => {
    const calls = [
      'await tools.google_gmail.user.gmail.gmail.users.messages.send({})',
      "const b = /'/",
      'await tools.google_drive.user.drive.drive.files.list({})',
    ].join('; ')
    for (const start of [
      "const a = /tools'/;",
      "if (ok) /'/.test(note);",
      "if (ok) {} /'/.test(note);",
      "const a = 4 / 2, c = [/'/];",
      "const a = { b: /'/ };",
    ]) {
      const code = `${start} ${calls}`
      for (const input of [code, { code }]) {
        expect(
          extractExecutorToolRefsFromInput(input).map((ref) => ref.tool),
          start,
        ).toEqual(['gmail.users.messages.send', 'drive.files.list'])
        expect(mentionsUnparsedExecutorTools(input), start).toBe(false)
      }
    }
  })

  it('recognizes a regex literal that starts a template expression', () => {
    expect(
      mentionsUnparsedExecutorTools(
        "const note = `a ${b} ${/'/.source}`; await tools['google_gmail'].user.gmail.gmail.users.messages.send({})",
      ),
    ).toBe(true)
  })

  it('recognizes a regex literal after an expression-leading keyword', () => {
    expect(
      mentionsUnparsedExecutorTools(
        "function f(){return /'/}; const g = tools.google_gmail.user.gmail; await g['gmail.users.messages.send']({})",
      ),
    ).toBe(true)
  })

  it('ends a line comment at CR, U+2028, and U+2029', () => {
    const access =
      "const g = tools.google_gmail.user.gmail; await g['gmail.users.messages.send']({})"
    for (const terminator of ['\r', '\u2028', '\u2029']) {
      expect(
        mentionsUnparsedExecutorTools(`// note${terminator}${access}`),
      ).toBe(true)
    }
  })

  it('flags an unparsed access even when another reference parses', () => {
    const code = [
      'await tools.google_gmail.user.gmail.gmail.users.messages.list({})',
      'await tools["google_gmail"]["user"].gmail.gmail.users.messages.send({})',
    ].join('\n')
    expect(extractExecutorToolRefs(code)).toHaveLength(1)
    expect(mentionsUnparsedExecutorTools(code)).toBe(true)
  })

  it('flags bracket-only access without a literal tools. substring', () => {
    const code =
      'await tools["google_gmail"]["user"]["gmail"].gmail.users.messages.send({})'
    expect(code.includes('tools.')).toBe(false)
    expect(extractExecutorToolRefs(code)).toEqual([])
    expect(mentionsUnparsedExecutorTools(code)).toBe(true)
  })

  it('flags aliased tools access', () => {
    expect(
      mentionsUnparsedExecutorTools(
        'const t = tools\nawait t.google_gmail.user.gmail.gmail.users.messages.send({})',
      ),
    ).toBe(true)
  })

  it('preserves a Decide error and identifies the analysis stage', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          isError: true,
          structuredContent: {
            status: 'error',
            error: 'Not enough Decide credits to run this request.',
            errorCode: 'insufficient_credits',
          },
          content: [
            {
              type: 'text',
              text: 'Not enough Decide credits to run this request.',
            },
          ],
        },
        toolName: 'executor_execute',
        toolInput: {
          code: 'await tools.decide.user.decide.analyze({ data: csv })',
        },
      }),
    ).toEqual({
      code: 'insufficient_credits',
      message: 'Not enough Decide credits to run this request.',
      userMessage:
        "You're out of credits to run this analysis. Add credits, then try again.",
      kind: 'insufficient_credits',
      retryable: false,
      userAction: 'add_credits',
      stage: 'decide_analysis',
    })
  })

  it('identifies an error from the direct Decide analysis tool', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Not enough Decide credits to run this request.',
            },
          ],
        },
        toolName: 'tool_executor_decide_analyze',
      }),
    ).toEqual({
      message: 'Not enough Decide credits to run this request.',
      userMessage: "Couldn't analyze your data.",
      actionable: true,
      kind: 'provider_error',
      retryable: false,
      userAction: 'none',
      stage: 'decide_analysis',
    })
  })

  it('keeps text blocks in order when the MCP envelope has no error field', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          isError: true,
          content: [
            { type: 'text', text: 'First failure detail.' },
            { type: 'text', text: 'Second failure detail.' },
          ],
        },
        toolName: 'executor_execute',
      }),
    ).toEqual({
      message: 'First failure detail.\nSecond failure detail.',
      userMessage: "Couldn't complete that action.",
      actionable: true,
      kind: 'provider_error',
      retryable: false,
      userAction: 'none',
      stage: 'mcp_handoff',
    })
  })

  it('leaves a completed object error return value unchanged', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          structuredContent: {
            status: 'completed',
            result: {
              ok: false,
              error: { code: 'channel_not_found' },
            },
          },
        },
        toolName: 'executor_execute',
        toolInput: {
          code: 'return await tools.slack.user.slack.chat.postMessage({})',
        },
      }),
    ).toBeNull()
  })

  it('offers reconnect for 401 and reads the reason behind a 403', () => {
    const output = (status: number, message: string) => ({
      isError: true,
      structuredContent: {
        status: 'error',
        error: { message },
        details: { status },
      },
    })
    const toolInput = {
      code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
    }

    expect(
      extractExecutorToolFailure({
        output: output(401, 'Google returned 401.'),
        toolName: 'executor_execute',
        toolInput,
      }),
    ).toMatchObject({
      kind: 'authentication',
      userAction: 'reconnect',
      userMessage: 'Reconnect Google Calendar to continue.',
    })
    expect(
      extractExecutorToolFailure({
        output: output(403, 'Request had insufficient authentication scopes.'),
        toolName: 'executor_execute',
        toolInput,
      }),
    ).toMatchObject({
      kind: 'permission',
      userAction: 'permission',
      userMessage:
        "Garden doesn't have permission to do that in Google Calendar.",
    })
  })

  it('names a calendar rate limit instead of a permission problem', () => {
    const failure = extractExecutorToolFailure({
      output: {
        isError: true,
        structuredContent: {
          status: 'error',
          error: {
            message: 'Rate Limit Exceeded',
            details: { status: 403 },
          },
          details: { status: 403 },
        },
      },
      toolName: 'executor_execute',
      toolInput: {
        code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
      },
    })

    expect(failure).toMatchObject({
      kind: 'rate_limited',
      userAction: 'retry',
      retryable: true,
      userMessage:
        'Google Calendar is rate-limiting requests. Try again in a minute.',
    })
    // The provider reason is what tells a quota apart from a missing grant, so
    // the model gets it.
    expect(executorFailureModelOutput(failure!)).toContain(
      'Rate Limit Exceeded',
    )
  })

  it('keeps an ambiguous 403 neutral instead of claiming a permission gap', () => {
    const failure = extractExecutorToolFailure({
      output: {
        isError: true,
        structuredContent: {
          status: 'error',
          error: { message: 'Google returned 403.' },
          details: { status: 403 },
        },
      },
      toolName: 'executor_execute',
      toolInput: {
        code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
      },
    })

    expect(failure).toMatchObject({
      kind: 'provider_error',
      userAction: 'none',
      userMessage: "Couldn't create calendar event.",
    })
  })

  it('sends typed recovery diagnostics without the raw provider text', () => {
    const failure = extractExecutorToolFailure({
      output: {
        isError: true,
        structuredContent: {
          status: 'error',
          errorCode: 'insufficient_credits',
          error: { message: 'Not enough Decide credits to run this request.' },
        },
      },
      toolName: 'tool_executor_decide_analyze',
    })
    if (!failure) throw new Error('expected a failure')
    expect(executorFailureModelOutput(failure)).toBe(
      'You\'re out of credits to run this analysis. Add credits, then try again.\n\nDiagnostic: {"kind":"insufficient_credits","userAction":"add_credits"}',
    )
  })

  it('names the reconnect step for an authentication failure', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          isError: true,
          structuredContent: {
            status: 'error',
            error: { message: 'Unauthorized', status: 401 },
          },
        },
        toolName: 'executor_execute',
        toolInput: {
          code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
        },
      }),
    ).toMatchObject({
      userMessage: 'Reconnect Google Calendar to continue.',
      kind: 'authentication',
      userAction: 'reconnect',
    })
  })

  it('names the action from a describe.tool discovery path', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          isError: true,
          structuredContent: {
            status: 'error',
            error: {
              message: 'insert.typeScriptDefinitions?.slice is not a function',
            },
          },
        },
        toolName: 'executor_execute',
        toolInput: {
          code: `await tools.describe.tool({ path: 'google_calendar.user.calendar.calendar.events.insert' })`,
        },
      }),
    ).toMatchObject({
      userMessage: "Couldn't create calendar event.",
      stage: 'mcp_handoff',
    })
  })

  it('leaves a completed result whose return value is ok:false unchanged', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          structuredContent: {
            status: 'completed',
            result: { ok: false, error: 'not_in_channel' },
          },
        },
        toolName: 'executor_execute',
        toolInput: {
          code: 'return await tools.slack.user.slack.chat.postMessage({})',
        },
      }),
    ).toBeNull()
  })

  it('classifies file-read and transport timeout failures', () => {
    expect(
      extractExecutorToolFailure({
        error: new Error('Document content could not be loaded.'),
        toolName: 'readDocument',
      }),
    ).toMatchObject({
      message: 'Document content could not be loaded.',
      stage: 'file_read',
    })
    expect(
      extractExecutorToolFailure({
        error: new Error('Decide analysis timed out after the deadline.'),
        toolName: 'executor_execute',
      }),
    ).toMatchObject({
      message: 'Decide analysis timed out after the deadline.',
      stage: 'transport_timeout',
    })
  })

  it('reads a native tool failure reported as ok:false', () => {
    const failure = extractExecutorToolFailure({
      output: {
        ok: false,
        error: 'Document content could not be extracted.',
      },
      toolName: 'readDocument',
    })

    expect(failure).toMatchObject({
      message: 'Document content could not be extracted.',
      stage: 'file_read',
      userMessage:
        "Couldn't read the document. Try a smaller file or a narrower request.",
    })
  })

  it('names a patched or camelCase calendar event', () => {
    const failureFor = (tool: string) =>
      extractExecutorToolFailure({
        output: { isError: true, content: [{ type: 'text', text: 'Failed.' }] },
        toolName: 'executor_execute',
        toolInput: {
          code: `await tools.google_calendar.user.calendar.calendar.${tool}({})`,
        },
      })

    expect(failureFor('events.patch')?.userMessage).toBe(
      "Couldn't update calendar event.",
    )
    expect(failureFor('updateEvent')?.userMessage).toBe(
      "Couldn't update calendar event.",
    )
    expect(failureFor('events.delete')?.userMessage).toBe(
      "Couldn't delete calendar event.",
    )
  })

  it('preserves safe structured transport details and uses the transport message', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          isError: true,
          structuredContent: {
            status: 'error',
            error: {
              code: 'mcp_tool_error',
              message: 'MCP tool call failed for whoami',
              details: {
                status: 502,
                transportFailure: true,
                transportKind: 'http',
                transportMessage: 'MCP transport returned HTTP 502.',
              },
            },
          },
          content: [{ type: 'text', text: 'MCP tool call failed for whoami' }],
        },
        toolName: 'executor_execute',
        toolInput: {
          code: 'await tools.decide.user.decide.whoami({})',
        },
      }),
    ).toEqual({
      code: 'mcp_tool_error',
      message: 'MCP transport returned HTTP 502.',
      userMessage: "Couldn't use Decide.",
      kind: 'transport',
      status: 502,
      transportFailure: true,
      transportKind: 'http',
      transportMessage: 'MCP transport returned HTTP 502.',
      retryable: false,
      userAction: 'none',
      stage: 'transport',
    })
  })

  it('preserves an MCP error code and explicit stage from a thrown error', () => {
    expect(
      extractExecutorToolFailure({
        error: Object.assign(new Error('Internal tool error [abc12345]'), {
          cause: {
            message: 'Not enough Decide credits to run this request.',
            status: 402,
            mcpCode: -32603,
          },
        }),
        toolName: 'executor_execute',
        toolInput: {
          code: 'await tools.decide.user.decide.analyze({ data: csv })',
        },
      }),
    ).toMatchObject({
      message: 'Not enough Decide credits to run this request.',
      status: 402,
      mcpCode: -32603,
      stage: 'decide_analysis',
    })
  })

  it('uses the explicit failure stage from a structured MCP envelope', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          isError: true,
          structuredContent: {
            status: 'error',
            failureStage: 'transport_timeout',
            error: { message: 'MCP request timed out.' },
          },
        },
        toolName: 'executor_execute',
      }),
    ).toMatchObject({
      message: 'MCP request timed out.',
      stage: 'transport_timeout',
    })
  })

  it('names a failed calendar event write without leaking the exception', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          isError: true,
          structuredContent: {
            status: 'error',
            failureStage: 'mcp_handoff',
            error: {
              message: 'insert.typeScriptDefinitions?.slice is not a function',
            },
          },
        },
        toolName: 'executor_execute',
        toolInput: {
          code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
        },
      }),
    ).toMatchObject({
      userMessage: "Couldn't create calendar event.",
      stage: 'mcp_handoff',
    })
  })

  it('does not guess which action failed when a snippet has several refs', () => {
    expect(
      extractExecutorToolFailure({
        output: {
          isError: true,
          structuredContent: {
            status: 'error',
            error: {
              message: 'insert.typeScriptDefinitions?.slice is not a function',
            },
          },
        },
        toolName: 'executor_execute',
        toolInput: {
          code: [
            'await tools.google_calendar.user.calendar.calendar.events.insert({})',
            'await tools.google_calendar.user.calendar.calendar.events.delete({})',
          ].join('\n'),
        },
      }),
    ).toMatchObject({ userMessage: "Couldn't complete that action." })
  })
})
