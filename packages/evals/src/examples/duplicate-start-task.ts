import { taskDefinitionSchema } from '../index.ts'

/** Two start requests sent together must create one run and both return it. */
export const duplicateStartTask = taskDefinitionSchema.parse({
  taskId: 'durability.duplicate-start-creates-one-run',
  version: 1,
  suite: 'durability',
  surface: 'issue_run',
  fixture: { fixtureId: 'issue-run-duplicate-start-v1', version: 1 },
  title: 'Create one run when two start requests arrive together',
  prompt: 'Write a short completion summary for this evaluation issue.',
  input: {},
  capabilities: {
    connectors: [],
    permissions: [],
  },
  successCriteria: [
    {
      criterionId: 'one-run-created',
      graderId: 'issue-run-count-equals',
      description: 'The issue has exactly one run after both requests.',
      expected: { runs: 1 },
      requiredEvidence: ['issue_run'],
    },
    {
      criterionId: 'duplicate-gets-same-run',
      graderId: 'duplicate-start-returns-run',
      description:
        'One request starts the run. The other is told that it is already running and gets the same run ID.',
      expected: { kinds: ['already_running', 'started'] },
      requiredEvidence: ['issue_run'],
    },
  ],
})
