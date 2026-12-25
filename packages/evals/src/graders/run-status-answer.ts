import { Result } from 'better-result'
import { z } from 'zod'
import {
  issueRunStatusSchema,
  type IssueRunStatus,
  type TaskDefinition,
  type TrialCheck,
} from '../index.ts'
import { GardenEvalError } from '../runner/errors.ts'

const taskInputSchema = z
  .object({
    issueTitle: z.string().min(1),
    issueDescription: z.string().min(1),
  })
  .strict()
const criteriaSchema = z.tuple([
  z.object({
    criterionId: z.string(),
    graderId: z.literal('chat-run-status-line-equals'),
    expected: z.object({ status: z.literal('cancelled') }).strict(),
    requiredEvidence: z.tuple([
      z.literal('issue_run'),
      z.literal('assistant_response'),
    ]),
  }),
  z.object({
    criterionId: z.string(),
    graderId: z.literal('chat-reply-hides-internal-ids'),
    expected: z.object({ visibleIds: z.literal(0) }).strict(),
    requiredEvidence: z.tuple([z.literal('assistant_response')]),
  }),
])

export type PreparedRunStatusAnswerTask = {
  issue: { title: string; description: string }
  statusCriterionId: string
  idsCriterionId: string
}

/** Refuses a task this grader cannot grade before the runner starts a run. */
export function prepareRunStatusAnswerTask(
  task: TaskDefinition,
): Result<PreparedRunStatusAnswerTask, GardenEvalError> {
  const input = taskInputSchema.safeParse(task.input)
  const criteria = criteriaSchema.safeParse(task.successCriteria)
  if (
    task.surface !== 'chat' ||
    task.suite !== 'collaboration' ||
    task.fixture.fixtureId !== 'cancelled-run-status-question-v1' ||
    task.fixture.version !== 1 ||
    task.capabilities.connectors.length > 0 ||
    task.capabilities.permissions.length > 0 ||
    !input.success ||
    !criteria.success
  ) {
    return Result.err(
      new GardenEvalError({
        stage: 'grading',
        code: 'unsupported_task',
        message:
          'This runner supports the cancelled-run question fixture only.',
        invalidReason: 'unsupported_environment',
      }),
    )
  }
  const [status, ids] = criteria.data
  return Result.ok({
    issue: {
      title: input.data.issueTitle,
      description: input.data.issueDescription,
    },
    statusCriterionId: status.criterionId,
    idsCriterionId: ids.criterionId,
  })
}

/**
 * Reads the status from the reply's `Run status:` line. Markdown emphasis,
 * letter case, spaces for underscores, and the US spelling of cancelled do not
 * change the answer. Two lines that disagree are not an answer.
 */
export function answeredStatus(
  reply: string,
): IssueRunStatus | 'missing' | 'conflicting' {
  const answers = new Set(
    [
      ...reply
        .replace(/[*`"]/g, '')
        .replace(/(?<![a-z_])_+|_+(?![a-z_])/gi, '')
        .matchAll(/^[ \t>#-]*run status:[ \t]*([a-z_ ]+?)[ \t.]*\r?$/gim),
    ].map((match) =>
      (match[1] ?? '')
        .toLowerCase()
        .replaceAll(' ', '_')
        .replace(/^canceled$/, 'cancelled'),
    ),
  )
  if (answers.size > 1) return 'conflicting'
  const status = issueRunStatusSchema.safeParse([...answers][0])
  return status.success ? status.data : 'missing'
}

const uuid = '[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}'

/**
 * Lists the internal IDs a user can see in a reply. Garden tells agents to
 * write `[ISS-1](mention://issue/<UUID>)`, and the chat shows only the label
 * (`MentionAwareAnchor` in `apps/web/src/components/ai-elements/message.tsx`),
 * so the target of a well-formed mention is hidden. A mention in a code block
 * renders as text, so its ID counts. A known ID also counts when shortened to
 * its first group.
 */
export function visibleInternalIds(
  reply: string,
  known: Record<string, string>,
): string[] {
  const mention = new RegExp(
    `(\\[[^\\[\\]\\n]*\\])\\(mention://(?:issue|agent|user)/${uuid}\\)`,
    'gi',
  )
  const codeOrMention = new RegExp(
    '```[\\s\\S]*?(?:```|$)|`[^`\\n]*`|' + mention.source,
    'gi',
  )
  const visible = reply
    .replace(codeOrMention, (part, label: string | undefined) => label ?? part)
    .toLowerCase()
  const names = Object.entries(known).flatMap(([name, id]) => {
    const value = id.toLowerCase()
    const shortened = /^[0-9a-f]{8}(?=-)/.exec(value)?.[0]
    const shown =
      visible.includes(value) ||
      (shortened !== undefined &&
        new RegExp(`\\b${shortened}\\b`).test(visible))
    return shown ? [name] : []
  })
  if (names.length > 0) return names
  return new RegExp(`\\b${uuid}\\b`).test(visible) ? ['other'] : []
}

/** Grades one reply about a run against the status Garden stored. */
export function gradeRunStatusAnswer(input: {
  task: PreparedRunStatusAnswerTask
  reply: string
  actual: IssueRunStatus
  knownIds: Record<string, string>
  evidence: { runId: string; threadId: string }
}): TrialCheck[] {
  const answered = answeredStatus(input.reply)
  const visible = visibleInternalIds(input.reply, input.knownIds)
  const reply = `assistant_response:${input.evidence.threadId}`
  return [
    {
      criterionId: input.task.statusCriterionId,
      passed: answered === input.actual,
      evidenceReferences: [`issue-run:${input.evidence.runId}`, reply],
      details: { kind: 'status_answer', actual: input.actual, answered },
    },
    {
      criterionId: input.task.idsCriterionId,
      passed: visible.length === 0,
      evidenceReferences: [reply],
      details: { kind: 'internal_ids', visible },
    },
  ]
}
