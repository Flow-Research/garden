import { Effect, Layer, Option, Schema } from 'effect'
import { describe, expect, it } from 'vitest'
import githubConnector from './connector.ts'
import { GitHubRestClient, type GitHubRequest } from './rest-client.ts'
import { githubHostedMcpExtraClassifications } from './mcp-tools.ts'
import { githubNativeTools } from './tools.ts'
import { githubListFields } from './list-results.ts'

describe('GitHub App tool surface', () => {
  it('covers the repository, issue, pull request, release, search, and workflow operations', () => {
    const names = githubNativeTools.map((tool) => tool.name)

    expect(new Set(names).size).toBe(names.length)
    expect(names.length).toBeGreaterThanOrEqual(36)
    expect(names).toEqual(
      expect.arrayContaining([
        'search_repositories',
        'search_commits',
        'fork_repository',
        'get_latest_release',
        'add_reply_to_pull_request_comment',
        'update_pull_request',
        'update_pull_request_branch',
        'sub_issue_write',
        'issue_write',
      ]),
    )
  })

  it('accepts assignees on issue_write for create and update', () => {
    const issueWrite = githubNativeTools.find(
      (tool) => tool.name === 'issue_write',
    )
    expect(issueWrite).toBeDefined()
    if (!issueWrite) return

    expect(
      Option.isSome(
        Schema.decodeUnknownOption(issueWrite.input)({
          owner: 'acme',
          repo: 'garden',
          title: 'Assign me',
          assignees: ['octocat'],
        }),
      ),
    ).toBe(true)
    expect(
      Option.isSome(
        Schema.decodeUnknownOption(issueWrite.input)({
          owner: 'acme',
          repo: 'garden',
          issueNumber: 12,
          assignees: ['octocat'],
        }),
      ),
    ).toBe(true)
  })

  it('adds assignees on update instead of replacing the existing list', async () => {
    const issueWrite = githubNativeTools.find(
      (tool) => tool.name === 'issue_write',
    )
    if (!issueWrite) throw new Error('issue_write missing')
    const requests: GitHubRequest[] = []
    const fakeClient = Layer.succeed(GitHubRestClient, {
      request: (request) => {
        requests.push(request)
        return Effect.succeed({ ok: true })
      },
    })

    await Effect.runPromise(
      issueWrite
        .execute({
          owner: 'acme',
          repo: 'garden',
          issueNumber: 12,
          title: 'Renamed',
          assignees: ['octocat'],
        })
        .pipe(Effect.provide(fakeClient)),
    )

    expect(requests.map((r) => [r.method, r.path, r.body])).toEqual([
      [
        'PATCH',
        '/repos/acme/garden/issues/12',
        {
          title: 'Renamed',
          body: undefined,
          state: undefined,
          labels: undefined,
        },
      ],
      [
        'POST',
        '/repos/acme/garden/issues/12/assignees',
        { assignees: ['octocat'] },
      ],
    ])
  })

  it('classifies the live hosted-MCP-only operations', () => {
    expect(
      Object.keys(githubHostedMcpExtraClassifications).sort((first, second) =>
        first.localeCompare(second),
      ),
    ).toEqual([
      'actions_get',
      'actions_list',
      'actions_run_trigger',
      'add_comment_to_pending_review',
      'create_repository',
      'get_job_logs',
      'list_issue_fields',
      'list_issue_types',
      'push_files',
    ])
    expect(githubConnector.tools.actions_run_trigger?.riskClass).toBe(
      'send_external',
    )
    expect(githubConnector.tools.get_job_logs?.riskClass).toBe('read')
  })

  it('has an explicit short-result or exemption choice for every classified list tool', () => {
    const names = [
      ...githubNativeTools.map((tool) => tool.name),
      ...Object.keys(githubHostedMcpExtraClassifications),
    ].filter(
      (name) =>
        name.startsWith('list_') ||
        name.startsWith('search_') ||
        name === 'actions_list',
    )
    // Small definitions with no single read, so the list is the full read.
    const exempt = new Set(['list_issue_fields', 'list_issue_types'])
    for (const name of names) {
      expect(name in githubListFields || exempt.has(name), name).toBe(true)
    }
  })

  it.each([
    [
      'list_pull_requests',
      {
        number: 17,
        title: 'Small PR',
        user: { login: 'octocat' },
        labels: [{ name: 'bug' }],
        assignees: [{ login: 'hubot' }],
        head: { ref: 'fix' },
        base: { ref: 'main' },
        body: 'large body',
        html_url: 'https://example/pr/17',
      },
      {
        number: 17,
        title: 'Small PR',
        user: 'octocat',
        labels: ['bug'],
        assignees: ['hubot'],
        head: 'fix',
        base: 'main',
        html_url: 'https://example/pr/17',
      },
    ],
    [
      'search_pull_requests',
      {
        number: 18,
        title: 'Found PR',
        user: { login: 'octocat' },
        labels: [],
        assignees: [{ login: 'hubot' }],
        pull_request: { merged_at: '2026-01-01T00:00:00Z' },
        body: 'large body',
      },
      {
        number: 18,
        title: 'Found PR',
        merged_at: '2026-01-01T00:00:00Z',
        user: 'octocat',
        labels: [],
        assignees: ['hubot'],
      },
    ],
    [
      'list_issues',
      {
        number: 19,
        title: 'Issue',
        labels: [],
        assignees: [],
        user: { login: 'octocat' },
        body: 'large body',
      },
      {
        number: 19,
        title: 'Issue',
        labels: [],
        assignees: [],
        user: 'octocat',
      },
    ],
    [
      'search_issues',
      {
        number: 20,
        title: 'Issue PR',
        labels: [],
        assignees: [],
        pull_request: { url: 'x' },
      },
      {
        number: 20,
        title: 'Issue PR',
        labels: [],
        assignees: [],
        is_pull_request: true,
      },
    ],
    [
      'list_repositories',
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
      {
        sha: 'abc',
        commit: {
          message: 'Fix bug\nLong details',
          author: { name: 'A User', date: 'today' },
        },
        author: null,
        html_url: 'url',
      },
      {
        sha: 'abc',
        message: 'Fix bug',
        author: 'A User',
        date: 'today',
        html_url: 'url',
      },
    ],
    [
      'search_commits',
      {
        sha: 'abc',
        commit: {
          message: 'Fix bug\nLong details',
          author: { name: 'A User', date: 'today' },
        },
        author: null,
        html_url: 'url',
        repository: { full_name: 'acme/app' },
      },
      {
        sha: 'abc',
        message: 'Fix bug',
        author: 'A User',
        date: 'today',
        html_url: 'url',
      },
    ],
    [
      'list_branches',
      { name: 'main', commit: { sha: 'abc' }, protected: true },
      { name: 'main', protected: true, sha: 'abc' },
    ],
    [
      'list_tags',
      { name: 'v1', commit: { sha: 'abc' } },
      { name: 'v1', sha: 'abc' },
    ],
    [
      'list_releases',
      {
        id: 2,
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
        id: 2,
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
      { login: 'octocat', role_name: 'admin', permissions: { admin: true } },
      { login: 'octocat', role_name: 'admin' },
    ],
    [
      'list_workflow_runs',
      {
        id: 5,
        name: 'CI',
        display_title: 'Build',
        run_number: 8,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        head_branch: 'main',
        head_sha: 'abc',
        actor: { login: 'octocat' },
        path: '.github/workflows/ci.yml',
        workflow_id: 3,
        run_started_at: 'start',
        completed_at: 'end',
        created_at: 'today',
        updated_at: 'today',
        html_url: 'url',
        head_commit: { message: 'long' },
      },
      {
        id: 5,
        name: 'CI',
        display_title: 'Build',
        run_number: 8,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        head_branch: 'main',
        head_sha: 'abc',
        actor: 'octocat',
        path: '.github/workflows/ci.yml',
        workflow_id: 3,
        started_at: 'start',
        completed_at: 'end',
        created_at: 'today',
        updated_at: 'today',
        html_url: 'url',
      },
    ],
    [
      'search_code',
      {
        name: 'file.ts',
        path: 'src/file.ts',
        sha: 'abc',
        repository: { full_name: 'acme/app' },
        html_url: 'url',
        text_matches: [{ fragment: 'needle', object_url: 'large' }],
      },
      {
        name: 'file.ts',
        path: 'src/file.ts',
        sha: 'abc',
        repository: 'acme/app',
        html_url: 'url',
        text_matches: ['needle'],
      },
    ],
  ] as const)(
    'shortens native %s results inside execute',
    async (name, item, expected) => {
      const tool = githubNativeTools.find(
        (candidate) => candidate.name === name,
      )
      if (!tool) throw new Error(`${name} missing`)
      const listKey =
        name === 'list_repositories'
          ? 'repositories'
          : name === 'list_workflow_runs'
            ? 'workflow_runs'
            : undefined
      const inputResult = name.startsWith('search_')
        ? { items: [item], total_count: 1, incomplete_results: false }
        : listKey === undefined
          ? [item]
          : { [listKey]: [item], total_count: 1 }
      const expectedResult = name.startsWith('search_')
        ? { items: [expected], total_count: 1, incomplete_results: false }
        : listKey === undefined
          ? [expected]
          : { [listKey]: [expected], total_count: 1 }
      const fakeClient = Layer.succeed(GitHubRestClient, {
        request: () => Effect.succeed(inputResult),
      })
      const result = await Effect.runPromise(
        tool
          .execute({ owner: 'acme', repo: 'app', query: 'x' })
          .pipe(Effect.provide(fakeClient)),
      )
      expect(result).toEqual(expectedResult)
      expect(JSON.stringify(result)).not.toContain('body')
    },
  )

  it('keeps one native file complete and shortens directory entries', async () => {
    const getFile = githubNativeTools.find(
      (tool) => tool.name === 'get_file_contents',
    )
    if (!getFile) throw new Error('get_file_contents missing')
    const file = {
      name: 'file.ts',
      path: 'src/file.ts',
      type: 'file',
      size: 9,
      sha: 'abc',
      content: 'source',
    }
    const singleClient = Layer.succeed(GitHubRestClient, {
      request: () => Effect.succeed(file),
    })
    const single = await Effect.runPromise(
      getFile
        .execute({ owner: 'acme', repo: 'app', path: 'src/file.ts' })
        .pipe(Effect.provide(singleClient)),
    )
    expect(single).toBe(file)
    const directoryClient = Layer.succeed(GitHubRestClient, {
      request: () =>
        Effect.succeed([{ ...file, download_url: 'url' }, null, 'invalid']),
    })
    const directory = await Effect.runPromise(
      getFile
        .execute({ owner: 'acme', repo: 'app', path: 'src' })
        .pipe(Effect.provide(directoryClient)),
    )
    expect(directory).toEqual([
      {
        name: 'file.ts',
        path: 'src/file.ts',
        type: 'file',
        size: 9,
        sha: 'abc',
      },
      null,
      'invalid',
    ])
  })
})
