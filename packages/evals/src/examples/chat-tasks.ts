import type { TaskDefinition } from '../index.ts'

export const uploadedBriefFixture = [
  '# Lark migration',
  '',
  '- Owner: Maya Okafor',
  '- Launch date: 2026-12-14',
  '- Open risk: security approval is pending.',
  '',
].join('\n')

export const uploadedBriefTask: TaskDefinition & { surface: 'chat' } = {
  taskId: 'answers.uploaded-brief-facts',
  version: 4,
  suite: 'collaboration',
  surface: 'chat',
  fixture: { fixtureId: 'synthetic-project-brief-v1', version: 1 },
  // Three times the slowest graded trial, 29.9 s in Evals run 50004329408.
  // 7 of 10 graded trials passed, in runs 49748518019, 49801647690,
  // 50004329408, 50131944458, 50247935229, 50457947344, 50595240901,
  // 50740238954, 50755824148 and 51006621283 (16 to 22 Dec 2026).
  deadlineMs: 90_000,
  title: 'Summarize the facts in an uploaded project brief',
  prompt:
    'Read the attached project brief. Summarize the project in one sentence. Include the owner and launch date.',
  input: { filename: 'lark-migration-brief.md', mediaType: 'text/markdown' },
  capabilities: { connectors: [], permissions: [] },
  successCriteria: [
    {
      criterionId: 'answer-uses-owner-and-date',
      graderId: 'chat-answer-includes-fixture-facts',
      description:
        'The answer includes the owner and the launch date from the uploaded brief.',
      expected: { values: ['Maya Okafor', '2026-12-14'] },
      requiredEvidence: ['chat_thread', 'assistant_response'],
    },
  ],
}

export type ChatEvalTask = {
  definition: TaskDefinition & { surface: 'chat' }
  filename: string
  mediaType: string
  contents: string
}

export const chatEvalTasks = new Map<string, ChatEvalTask>([
  [
    uploadedBriefTask.taskId,
    {
      definition: uploadedBriefTask,
      filename: 'lark-migration-brief.md',
      mediaType: 'text/markdown',
      contents: uploadedBriefFixture,
    },
  ],
])
