import { Buffer } from 'node:buffer'
import {
  ConnectionName,
  IntegrationSlug,
  ToolAddress,
  ToolName,
  ToolResult,
  type Tool,
} from '@executor-js/sdk/core'
import { Effect } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecutorIdentity, ExecutorRuntimeEnv } from '../executor-runtime'
import { GoogleDriveReadError } from '../google-drive-reader'
import { readMeetingNotes } from './read-notes'

const integration = IntegrationSlug.make('google_drive')
const workspaceId = 'workspace'
const fileId = 'drive-file'
const organizerEmail = 'organizer@example.test'
const name = 'Planning - 2026/12/07 10:58 WAT - Notes by Gemini'
const modifiedTime = '2026-12-07T12:00:00Z'
const text = 'Decisions and next steps'
const notes = {
  kind: 'notes',
  text,
  name,
  modifiedTime,
}
const metadata = ToolResult.ok({
  id: fileId,
  name,
  mimeType: 'application/vnd.google-apps.document',
  modifiedTime,
  trashed: false,
  owners: [{ emailAddress: organizerEmail }],
})
const exported = ToolResult.ok({
  _tag: 'ToolFile',
  mimeType: 'text/plain',
  encoding: 'base64',
  data: Buffer.from(text).toString('base64'),
  byteLength: Buffer.byteLength(text),
})
const rejected = (status: number, details?: unknown) =>
  ToolResult.fail({
    code: 'upstream_http_error',
    status,
    message: 'Provider request failed',
    details,
  })

function connectionTools(connectionLabel: string) {
  const connection = ConnectionName.make(connectionLabel)
  const tool = (name: string): Tool => ({
    address: ToolAddress.make(
      `tools.${integration}.user.${connection}.${name}`,
    ),
    connection,
    description: '',
    integration,
    name: ToolName.make(name),
    owner: 'user',
    pluginId: 'openapi',
  })
  return {
    get: tool('drive.files.get'),
    export: tool('drive.files.export'),
  }
}

function driveConnection(
  connectionLabel: string,
  getResult: unknown = metadata,
) {
  const tools = connectionTools(connectionLabel)
  return [
    { tool: tools.get, response: getResult },
    { tool: tools.export, response: exported },
  ]
}

function executor(...entries: readonly { tool: Tool; response: unknown }[]) {
  const byAddress = new Map(
    entries.map(({ tool, response }) => [tool.address, response]),
  )
  return {
    tools: {
      list: vi.fn(() => Effect.succeed(entries.map(({ tool }) => tool))),
    },
    execute: vi.fn((address: ToolAddress) =>
      Effect.succeed(byAddress.get(address)),
    ),
  }
}

const members = new Map<string, ReturnType<typeof executor>>()
const executorProgramForEnv = vi.fn(
  (
    _env: ExecutorRuntimeEnv,
    identity: ExecutorIdentity,
    use: (client: ReturnType<typeof executor>) => Effect.Effect<unknown>,
  ) => use(members.get(identity.subject) ?? executor()),
)
vi.mock('../executor-runtime', () => ({
  executorProgramForEnv: (...args: Parameters<typeof executorProgramForEnv>) =>
    executorProgramForEnv(...args),
}))

const env = {} as ExecutorRuntimeEnv
const read = (memberIds: readonly string[], lastModifiedTime?: string) =>
  Effect.runPromise(
    readMeetingNotes(env, {
      workspaceId,
      fileId,
      organizerEmail,
      memberIds,
      lastModifiedTime,
    }),
  )

beforeEach(() => {
  members.clear()
  executorProgramForEnv.mockClear()
})

describe('Meeting notes member selection', () => {
  it('tries a denied member then uses the next member and stops', async () => {
    members.set(
      'first',
      executor(...driveConnection('personal', rejected(403))),
    )
    members.set('second', executor(...driveConnection('personal')))
    members.set('third', executor(...driveConnection('personal')))

    await expect(read(['first', 'second', 'third'])).resolves.toEqual({
      ...notes,
      memberId: 'second',
    })
    expect(
      executorProgramForEnv.mock.calls.map(([, identity]) => identity),
    ).toEqual([
      { tenant: workspaceId, subject: 'first' },
      { tenant: workspaceId, subject: 'second' },
    ])
  })

  it('tries a member’s second Drive connection when the first fails', async () => {
    const member = executor(
      ...driveConnection('first', rejected(404)),
      ...driveConnection('second'),
    )
    members.set('member', member)

    await expect(read(['member'])).resolves.toEqual({
      ...notes,
      memberId: 'member',
    })
    const first = connectionTools('first')
    const second = connectionTools('second')
    expect(member.execute.mock.calls.map(([address]) => address)).toEqual([
      first.get.address,
      second.get.address,
      second.export.address,
      second.get.address,
    ])
  })

  it('stops at unchanged without exporting or trying later members', async () => {
    const member = executor(...driveConnection('personal'))
    members.set('first', member)
    members.set('second', executor(...driveConnection('personal')))

    await expect(read(['first', 'second'], modifiedTime)).resolves.toEqual({
      kind: 'unchanged',
    })
    expect(member.execute).toHaveBeenCalledTimes(1)
    expect(executorProgramForEnv).toHaveBeenCalledTimes(1)
  })

  it('returns unavailable when the named members cannot read the notes', async () => {
    members.set(
      'denied',
      executor(...driveConnection('personal', rejected(403))),
    )
    const outsider = executor(...driveConnection('personal'))
    members.set('outside-the-list', outsider)

    await expect(read(['denied', 'disconnected'])).resolves.toEqual({
      kind: 'unavailable',
    })
    expect(
      executorProgramForEnv.mock.calls.map(([, identity]) => identity.subject),
    ).toEqual(['denied', 'disconnected'])
    expect(outsider.tools.list).not.toHaveBeenCalled()
    expect(outsider.execute).not.toHaveBeenCalled()
  })

  it('returns unavailable without opening Executor for an empty member list', async () => {
    await expect(read([])).resolves.toEqual({ kind: 'unavailable' })
    expect(executorProgramForEnv).not.toHaveBeenCalled()
  })

  it('tries the remaining members after a temporary failure', async () => {
    members.set(
      'first',
      executor(...driveConnection('personal', rejected(503))),
    )
    members.set('second', executor(...driveConnection('personal')))

    await expect(read(['first', 'second'])).resolves.toEqual({
      ...notes,
      memberId: 'second',
    })
  })

  it('returns a typed failure when a temporary failure is followed by a denial', async () => {
    members.set(
      'first',
      executor(...driveConnection('personal', rejected(429))),
    )
    const denied = executor(...driveConnection('personal', rejected(403)))
    members.set('second', denied)

    await expect(read(['first', 'second'])).rejects.toBeInstanceOf(
      GoogleDriveReadError,
    )
    expect(denied.execute).toHaveBeenCalledTimes(1)
  })

  it('preserves a quota 403 as a failure', async () => {
    const quota = rejected(403, {
      upstream: {
        details: {
          error: { errors: [{ reason: 'userRateLimitExceeded' }] },
        },
      },
    })
    members.set('limited', executor(...driveConnection('personal', quota)))

    await expect(read(['limited'])).rejects.toBeInstanceOf(GoogleDriveReadError)
  })
})
