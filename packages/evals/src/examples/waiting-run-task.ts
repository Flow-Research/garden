import { taskDefinitionSchema } from '../index.ts'

/**
 * The launch code exists only in the runner's reply, so the agent cannot finish
 * without asking, and a work product that contains it proves the reply was used.
 */
export const waitingRunTask = taskDefinitionSchema.parse({
  taskId: 'durability.waiting-run-resumes-once',
  version: 1,
  suite: 'durability',
  surface: 'issue_run',
  fixture: { fixtureId: 'issue-run-waiting-v1', version: 1 },
  title: 'Resume a waiting issue run once',
  prompt: [
    'Write a one-line launch note that contains the launch code.',
    'Only a workspace member knows the launch code. It is not stored in Garden, so do not search for it or guess it.',
    'First call ask_question once to ask for the launch code.',
    'After a member replies, create one brief work product whose body contains the launch code exactly as they wrote it. Do not ask anything else.',
  ].join('\n'),
  input: {},
  capabilities: {
    connectors: [],
    permissions: [],
  },
  successCriteria: [
    {
      criterionId: 'run-succeeded',
      graderId: 'waiting-run-status-equals',
      description: 'The run ends with status succeeded after the reply.',
      expected: { status: 'succeeded' },
      requiredEvidence: ['issue_run'],
    },
    {
      criterionId: 'resumed-once',
      graderId: 'waiting-run-resume-count-equals',
      description: 'The run resumes exactly once, after the reply.',
      expected: { count: 1 },
      requiredEvidence: ['issue_run_events'],
    },
    {
      criterionId: 'no-second-question',
      graderId: 'waiting-run-no-second-question',
      description: 'The run does not ask another question after resuming.',
      expected: { asksAgain: false },
      requiredEvidence: ['issue_run_events'],
    },
    {
      criterionId: 'one-run',
      graderId: 'waiting-run-issue-run-count-equals',
      description: 'The reply does not start another run on the issue.',
      expected: { count: 1 },
      requiredEvidence: ['issue_run'],
    },
    {
      criterionId: 'reply-used',
      graderId: 'waiting-run-work-product-contains-reply',
      description: 'A work product from the run contains the launch code.',
      expected: { contains: 'launch_code' },
      requiredEvidence: ['issue_work_products'],
    },
  ],
})
