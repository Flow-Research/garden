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
  // Three times the slowest of 10 trials on the eval target, 16 to 22 Dec 2026.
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
