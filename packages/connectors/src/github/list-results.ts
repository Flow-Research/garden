import { Result } from 'better-result'

type Item = Record<string, unknown>
type ItemFields = Record<string, (item: Item) => unknown>

const isItem = (value: unknown): value is Item =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Hosted GitHub tools already send some objects as their name, so a string is kept. */
const nameOf = (value: unknown, key: string): unknown =>
  isItem(value) ? value[key] : value

const keep = (...keys: string[]): ItemFields =>
  Object.fromEntries(keys.map((key) => [key, (item) => item[key]]))

const flatten = (key: string, nameKey: string): ItemFields => ({
  [key]: (item) => nameOf(item[key], nameKey),
})

const flattenAll = (key: string, nameKey: string): ItemFields => ({
  [key]: (item) => {
    const values = item[key]
    return Array.isArray(values)
      ? values.map((value) => nameOf(value, nameKey))
      : undefined
  },
})

const pullRequest: ItemFields = {
  ...keep('number', 'title', 'state', 'draft'),
  ...flatten('user', 'login'),
  ...flattenAll('labels', 'name'),
  ...flattenAll('assignees', 'login'),
  ...flatten('head', 'ref'),
  ...flatten('base', 'ref'),
  ...keep('created_at', 'updated_at', 'closed_at'),
  // Search results nest the merge time under `pull_request`.
  merged_at: (item) => item.merged_at ?? nameOf(item.pull_request, 'merged_at'),
  ...keep('html_url'),
}

const issue: ItemFields = {
  ...keep('number', 'title', 'state', 'state_reason'),
  ...flatten('user', 'login'),
  ...flattenAll('labels', 'name'),
  ...flattenAll('assignees', 'login'),
  ...flatten('milestone', 'title'),
  ...keep('comments', 'created_at', 'updated_at', 'closed_at', 'html_url'),
  // GitHub's REST issue lists include pull requests.
  is_pull_request: (item) => (item.pull_request ? true : undefined),
}

const repository = keep(
  'full_name',
  'private',
  'archived',
  'fork',
  'language',
  'default_branch',
  'updated_at',
  'pushed_at',
  'html_url',
)

const commit: ItemFields = {
  ...keep('sha'),
  message: (item) => {
    const message = nameOf(item.commit, 'message')
    return typeof message === 'string' ? message.split(/\r?\n/, 1)[0] : message
  },
  author: (item) =>
    nameOf(item.author, 'login') ??
    nameOf(nameOf(item.commit, 'author'), 'name'),
  date: (item) => nameOf(nameOf(item.commit, 'author'), 'date'),
  ...keep('html_url'),
}

const commitSha: ItemFields = {
  sha: (item) => nameOf(item.commit, 'sha') ?? item.sha,
}

/** `actions_list` returns workflows, runs, jobs or artifacts, so this covers all four. */
const workflow: ItemFields = {
  ...keep(
    'id',
    'name',
    'display_title',
    'run_number',
    'event',
    'status',
    'conclusion',
    'head_branch',
    'head_sha',
  ),
  ...flatten('actor', 'login'),
  ...keep('path', 'state', 'run_id', 'workflow_id'),
  started_at: (item) => item.run_started_at ?? item.started_at,
  ...keep(
    'completed_at',
    'created_at',
    'updated_at',
    'size_in_bytes',
    'expired',
    'html_url',
  ),
}

/** The fields each GitHub list tool returns per item, for native and hosted tools. */
export const githubListFields: Readonly<Record<string, ItemFields>> = {
  list_pull_requests: pullRequest,
  search_pull_requests: pullRequest,
  list_issues: issue,
  search_issues: issue,
  list_repositories: repository,
  search_repositories: repository,
  list_commits: commit,
  search_commits: commit,
  list_branches: { ...keep('name', 'protected'), ...commitSha },
  list_tags: { ...keep('name'), ...commitSha },
  list_releases: {
    ...keep('id', 'tag_name', 'name', 'draft', 'prerelease', 'published_at'),
    ...flatten('author', 'login'),
    ...keep('html_url'),
  },
  list_repository_collaborators: keep('login', 'role_name'),
  list_workflow_runs: workflow,
  actions_list: workflow,
  search_code: {
    ...keep('name', 'path', 'sha'),
    ...flatten('repository', 'full_name'),
    ...keep('html_url'),
    text_matches: (item) =>
      Array.isArray(item.text_matches)
        ? item.text_matches.map((match) => nameOf(match, 'fragment'))
        : undefined,
  },
  get_file_contents: keep('name', 'path', 'type', 'size', 'sha'),
}

const shortenItem = (fields: ItemFields, item: unknown): unknown => {
  // An item with none of the expected fields is a shape we do not know.
  if (!isItem(item) || !Object.keys(item).some((key) => key in fields))
    return item
  return Object.fromEntries(
    Object.entries(fields)
      .map(([key, read]) => [key, read(item)])
      .filter(([, value]) => value !== undefined && value !== null),
  )
}

/** Finds the list at any depth: hosted tools nest it, as in `{ jobs: { jobs: [] } }`. */
const shortenLists = (fields: ItemFields, value: unknown): unknown => {
  if (Array.isArray(value))
    return value.map((item) => shortenItem(fields, item))
  if (!isItem(value)) return value
  const entries = Object.entries(value).map(
    ([key, child]) => [key, shortenLists(fields, child)] as const,
  )
  return entries.some(([key, child]) => child !== value[key])
    ? Object.fromEntries(entries)
    : value
}

/**
 * Keeps only the fields an agent needs to pick an item from a GitHub list.
 * Every later model step resends a tool result, so a full list is paid for many
 * times. Totals and page details stay. Tools outside the table are unchanged.
 */
export function shortenGitHubListResult(
  toolName: string,
  result: unknown,
): unknown {
  const fields = githubListFields[toolName]
  if (!fields) return result
  // Only a folder is a bare array. A hosted file is `{ content: [...] }`, whose
  // parts hold the file text.
  if (toolName === 'get_file_contents' && !Array.isArray(result)) return result
  return shortenLists(fields, result)
}

/** Does the same for a hosted result, which carries its JSON inside MCP text parts. */
export function shortenGitHubHostedMcpResult(
  toolName: string,
  result: unknown,
): unknown {
  if (!githubListFields[toolName] || !isItem(result) || result.isError === true)
    return result
  const shortened = { ...result }
  if (Array.isArray(result.content)) {
    shortened.content = result.content.map((part: unknown) => {
      if (!isItem(part) || typeof part.text !== 'string') return part
      const text = part.text
      return Result.try((): unknown => JSON.parse(text)).match({
        ok: (value) => {
          const short = shortenGitHubListResult(toolName, value)
          return short === value
            ? part
            : { ...part, text: JSON.stringify(short) }
        },
        err: () => part,
      })
    })
  }
  if (result.structuredContent !== undefined) {
    shortened.structuredContent = shortenGitHubListResult(
      toolName,
      result.structuredContent,
    )
  }
  return shortened
}
