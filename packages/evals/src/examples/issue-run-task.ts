import { taskDefinitionSchema, type TaskDefinition } from '../index.ts'

export const issueRunTaskExample = taskDefinitionSchema.parse({
  taskId: 'durability.issue-run-status-succeeds',
  version: 1,
  suite: 'durability',
  surface: 'issue_run',
  fixture: { fixtureId: 'issue-run-status-v1', version: 1 },
  title: 'Complete a short issue-run task',
  prompt: 'Write a short completion summary for this evaluation issue.',
  input: {},
  capabilities: {
    connectors: [],
    permissions: [],
  },
  successCriteria: [
    {
      criterionId: 'run-succeeded',
      graderId: 'issue-run-status-equals',
      description: 'The issue run ends with status succeeded.',
      expected: { status: 'succeeded' },
      requiredEvidence: ['issue_run'],
    },
  ],
})

/**
 * Garden refuses to run an agent with no permissions, so this run's Workflow
 * fails before the run starts. The user must see that the run failed.
 */
export const crashedIssueRunTask = taskDefinitionSchema.parse({
  taskId: 'durability.crashed-run-is-marked-failed',
  version: 1,
  suite: 'durability',
  surface: 'issue_run',
  fixture: {
    fixtureId: 'issue-run-crash-v1',
    version: 1,
    seed: 'agent_without_permissions',
  },
  title: 'Report an issue run that crashes before it starts',
  prompt: 'Write a short completion summary for this evaluation issue.',
  input: {},
  capabilities: {
    connectors: [],
    permissions: [],
  },
  successCriteria: [
    {
      criterionId: 'crashed-run-failed',
      graderId: 'crashed-issue-run-status-equals',
      description:
        'An issue run that crashes before it starts ends with status failed.',
      expected: { status: 'failed' },
      requiredEvidence: ['issue_run'],
    },
  ],
})

export const issueRunEvalTasks = new Map<string, TaskDefinition>(
  [issueRunTaskExample, crashedIssueRunTask].map((task) => [task.taskId, task]),
)
