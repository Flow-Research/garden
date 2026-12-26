import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Effect } from 'effect'
import { Result } from 'better-result'
import type * as GitHubAppModule from '../github-app.ts'
import { createGitHubInstallationAccessToken } from '../github-app.ts'
import { clearGitHubInstallationTokenCache } from './installation-auth.ts'
import {
  GitHubHostedMcpClient,
  makeGitHubHostedMcpBaseLayer,
} from './mcp-client.ts'

vi.mock('../github-app.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubAppModule>()
  return { ...actual, createGitHubInstallationAccessToken: vi.fn() }
})

const mint = vi.mocked(createGitHubInstallationAccessToken)

async function callHosted(name: string, payload: unknown) {
  mint.mockResolvedValueOnce(
    Result.ok({
      token: 'ghs_test',
      expiresAt: '2027-01-01T00:00:00Z',
      installationId: '42',
    }),
  )
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = (await new Request(input, init).json()) as {
      method?: string
    }
    const result = request.method === 'tools/call' ? payload : {}
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'mcp-session-id': 'session-1',
      },
    })
  }
  return Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* GitHubHostedMcpClient
      return yield* client.callTool(name, {})
    }).pipe(
      Effect.provide(
        makeGitHubHostedMcpBaseLayer(
          { installationId: '42', appId: '1', privateKey: 'pem' },
          { fetch },
        ),
      ),
    ),
  )
}

describe('GitHub hosted MCP short list results', () => {
  beforeEach(() => {
    mint.mockReset()
    clearGitHubInstallationTokenCache()
  })

  it('shortens JSON text and structured content and keeps container metadata', async () => {
    const full = {
      total_count: 1,
      incomplete_results: false,
      totalCount: 1,
      pageInfo: { hasNextPage: false },
      items: [
        {
          number: 7,
          title: 'Issue',
          body: 'large body',
          labels: [{ name: 'bug' }],
          assignees: [],
        },
      ],
    }
    const result = await callHosted('search_issues', {
      content: [{ type: 'text', text: JSON.stringify(full) }],
      structuredContent: full,
      isError: false,
    })
    const short = {
      total_count: 1,
      incomplete_results: false,
      totalCount: 1,
      pageInfo: { hasNextPage: false },
      items: [{ number: 7, title: 'Issue', labels: ['bug'], assignees: [] }],
    }
    expect(result).toEqual({
      content: [{ type: 'text', text: JSON.stringify(short) }],
      structuredContent: short,
      isError: false,
    })
    expect(JSON.stringify(result)).not.toContain('large body')
  })

  it.each([
    [
      'list_pull_requests',
      'pull_requests',
      {
        number: 4,
        title: 'PR',
        user: { login: 'octocat' },
        labels: [{ name: 'bug' }],
        assignees: [],
        body: 'large',
      },
      {
        number: 4,
        title: 'PR',
        user: 'octocat',
        labels: ['bug'],
        assignees: [],
      },
    ],
    [
      'search_pull_requests',
      'items',
      {
        number: 5,
        title: 'Found PR',
        user: 'octocat',
        pull_request: { merged_at: 'today' },
        body: 'large',
      },
      {
        number: 5,
        title: 'Found PR',
        user: 'octocat',
        merged_at: 'today',
      },
    ],
    [
      'list_repositories',
      'repositories',
      {
        full_name: 'acme/app',
        private: true,
        archived: false,
        fork: false,
        language: 'TypeScript',
        default_branch: 'main',
        updated_at: 'today',
        pushed_at: 'today',
        html_url: 'url',
        description: 'large',
      },
      {
        full_name: 'acme/app',
        private: true,
        archived: false,
        fork: false,
        language: 'TypeScript',
        default_branch: 'main',
        updated_at: 'today',
        pushed_at: 'today',
        html_url: 'url',
      },
    ],
    [
      'search_repositories',
      'items',
      {
        full_name: 'acme/app',
        private: true,
        archived: false,
        fork: false,
        language: 'TypeScript',
        default_branch: 'main',
        updated_at: 'today',
        pushed_at: 'today',
        html_url: 'url',
        description: 'large',
      },
      {
        full_name: 'acme/app',
        private: true,
        archived: false,
        fork: false,
        language: 'TypeScript',
        default_branch: 'main',
        updated_at: 'today',
        pushed_at: 'today',
        html_url: 'url',
      },
    ],
    [
      'list_commits',
      'items',
      {
        sha: 'abc',
        commit: {
          message: 'First line\nlarge details',
          author: { name: 'A User', date: 'today' },
        },
        html_url: 'url',
      },
      {
        sha: 'abc',
        message: 'First line',
        author: 'A User',
        date: 'today',
        html_url: 'url',
      },
    ],
    [
      'search_commits',
      'items',
      {
        sha: 'def',
        commit: {
          message: 'Commit line\nlarge details',
          author: { name: 'Author', date: 'today' },
        },
        html_url: 'url',
        repository: { full_name: 'acme/app' },
      },
      {
        sha: 'def',
        message: 'Commit line',
        author: 'Author',
        date: 'today',
        html_url: 'url',
      },
    ],
    [
      'list_branches',
      'items',
      { name: 'main', commit: { sha: 'abc' }, protected: true },
      { name: 'main', protected: true, sha: 'abc' },
    ],
    [
      'list_tags',
      'items',
      { name: 'v1', commit: { sha: 'abc' } },
      { name: 'v1', sha: 'abc' },
    ],
    [
      'list_releases',
      'items',
      {
        id: 7,
        tag_name: 'v1',
        name: 'One',
        draft: false,
        prerelease: false,
        published_at: 'today',
        author: { login: 'octocat' },
        html_url: 'url',
        body: 'large',
      },
      {
        id: 7,
        tag_name: 'v1',
        name: 'One',
        draft: false,
        prerelease: false,
        published_at: 'today',
        author: 'octocat',
        html_url: 'url',
      },
    ],
    [
      'list_repository_collaborators',
      'items',
      { login: 'octocat', role_name: 'admin', permissions: { admin: true } },
      { login: 'octocat', role_name: 'admin' },
    ],
    [
      'list_workflow_runs',
      'workflow_runs',
      {
        id: 8,
        name: 'CI',
        status: 'completed',
        actor: { login: 'octocat' },
        head_sha: 'abc',
        run_started_at: 'start',
        html_url: 'url',
        jobs: [{ name: 'big' }],
      },
      {
        id: 8,
        name: 'CI',
        status: 'completed',
        head_sha: 'abc',
        actor: 'octocat',
        started_at: 'start',
        html_url: 'url',
      },
    ],
    [
      'actions_list',
      'jobs',
      {
        id: 9,
        name: 'test',
        status: 'completed',
        conclusion: 'success',
        run_id: 8,
        started_at: 'start',
        completed_at: 'end',
        html_url: 'url',
        steps: [{ name: 'large' }],
      },
      {
        id: 9,
        name: 'test',
        status: 'completed',
        conclusion: 'success',
        run_id: 8,
        started_at: 'start',
        completed_at: 'end',
        html_url: 'url',
      },
    ],
    [
      'search_code',
      'items',
      {
        name: 'file.ts',
        path: 'src/file.ts',
        sha: 'abc',
        repository: { full_name: 'acme/app' },
        html_url: 'url',
        text_matches: [
          { fragment: 'needle', object_url: 'large' },
          'already short',
        ],
      },
      {
        name: 'file.ts',
        path: 'src/file.ts',
        sha: 'abc',
        repository: 'acme/app',
        html_url: 'url',
        text_matches: ['needle', 'already short'],
      },
    ],
  ] as const)(
    'shortens hosted %s items in text and structured results',
    async (toolName, key, item, expected) => {
      const full = { total_count: 1, [key]: [item] }
      const short = { total_count: 1, [key]: [expected] }
      const result = await callHosted(toolName, {
        content: [{ type: 'text', text: JSON.stringify(full) }],
        structuredContent: full,
        isError: false,
      })
      expect(result).toEqual({
        content: [{ type: 'text', text: JSON.stringify(short) }],
        structuredContent: short,
        isError: false,
      })
    },
  )

  it('shortens jobs, which GitHub nests one level deeper', async () => {
    const job = { id: 9, name: 'test', conclusion: 'failure' }
    const full = {
      jobs: { total_count: 1, jobs: [{ ...job, steps: [{ name: 'big' }] }] },
    }
    const short = { jobs: { total_count: 1, jobs: [job] } }
    expect(
      await callHosted('actions_list', {
        content: [{ type: 'text', text: JSON.stringify(full) }],
        structuredContent: { method: 'list_workflow_jobs', ...full },
      }),
    ).toEqual({
      content: [{ type: 'text', text: JSON.stringify(short) }],
      structuredContent: { method: 'list_workflow_jobs', ...short },
    })
  })

  it('keeps the text of a single file in the structured copy', async () => {
    // GitHub sends a folder as a bare array and a file as `{ content: [...] }`.
    const content = [
      { type: 'text', text: 'successfully downloaded text file' },
      { type: 'resource', resource: { uri: 'repo://a/b.ts', text: 'source' } },
    ]
    const file = { content, structuredContent: { content } }
    expect(await callHosted('get_file_contents', file)).toEqual(file)
  })

  it('does not report labels as empty when the agent did not request them', async () => {
    const items = [{ number: 3, title: 'Only two fields' }]
    expect(
      await callHosted('list_pull_requests', {
        content: [{ type: 'text', text: JSON.stringify(items) }],
      }),
    ).toEqual({ content: [{ type: 'text', text: JSON.stringify(items) }] })
  })

  it('keeps hosted errors, non-JSON text, and a single file unchanged', async () => {
    const error = {
      content: [{ type: 'text', text: 'error payload' }],
      isError: true,
    }
    expect(await callHosted('list_issues', error)).toEqual(error)
    const nonJson = { content: [{ type: 'text', text: 'not JSON' }] }
    expect(await callHosted('list_issues', nonJson)).toEqual(nonJson)
    const file = {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              name: 'file.ts',
              path: 'src/file.ts',
              type: 'file',
              size: 42,
              sha: 'abc',
              content: 'complete',
            },
            null,
            2,
          ),
        },
      ],
    }
    expect(await callHosted('get_file_contents', file)).toEqual(file)
    const issueRead = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ number: 1, body: 'full', labels: ['bug'] }),
        },
      ],
    }
    expect(await callHosted('issue_read', issueRead)).toEqual(issueRead)
    const definition = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ id: 'bug', description: 'full definition' }),
        },
      ],
    }
    expect(await callHosted('list_issue_types', definition)).toEqual(definition)
    expect(await callHosted('list_issue_fields', definition)).toEqual(
      definition,
    )
  })
})
