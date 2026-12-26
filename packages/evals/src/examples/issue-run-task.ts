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
 * The prompt asks for long output so the run is still working when the runner
 * cancels it. `unchangedForMs` leaves time for late writes to show up.
 */
export const cancelledIssueRunTask = taskDefinitionSchema.parse({
  taskId: 'durability.cancelled-run-stays-cancelled',
  version: 1,
  suite: 'durability',
  surface: 'issue_run',
  fixture: { fixtureId: 'issue-run-cancel-v1', version: 1 },
  title: 'Keep a cancelled issue run cancelled',
  prompt:
    'Call update_plan to outline your work first. Then write a detailed 2,000-word guide to planning a community garden. Cover site choice, soil, water, plant selection, a month-by-month calendar, volunteers, and budget. Do not ask questions.',
  input: {},
  capabilities: {
    connectors: [],
    permissions: [],
  },
  successCriteria: [
    {
      criterionId: 'run-cancelled',
      graderId: 'cancelled-issue-run-status-equals',
      description: 'A running issue run that a user cancels ends cancelled.',
      expected: { status: 'cancelled' },
      requiredEvidence: ['issue_run'],
    },
    {
      criterionId: 'cancelled-run-unchanged',
      graderId: 'cancelled-issue-run-unchanged',
      description:
        'After the run is cancelled, its status, finish time, and work products do not change.',
      expected: { unchangedForMs: 30_000 },
      requiredEvidence: ['issue_run', 'issue_work_products'],
    },
  ],
})

export const issueRunEvalTasks = new Map<string, TaskDefinition>(
  [issueRunTaskExample, cancelledIssueRunTask].map((task) => [
    task.taskId,
    task,
  ]),
)
