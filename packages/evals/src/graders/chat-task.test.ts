import assert from 'node:assert/strict'
import { it } from 'node:test'
import { uploadedBriefAnswerCases } from './chat-task-cases.ts'
import {
  checkChatTaskCodeGate,
  gradeChatTask,
  jevVerdict,
} from './chat-task.ts'
import { uploadedBriefTask } from '../examples/chat-tasks.ts'
import { createTrialIdentity } from '../runner/issue-run.ts'
import { createInvalidChatTrialReport } from '../runner/chat-task.ts'
import { jevResponseFixture } from './jev-response.fixture.ts'

const owner = 'Maya Okafor'
const date = '2026-12-14'

it('runs the code gate against all 14 uploaded brief examples', () => {
  for (const example of uploadedBriefAnswerCases) {
    const result = checkChatTaskCodeGate(example.answer, owner, date)
    assert.equal(result.passed, example.codeGate, example.id)
  }
})

it('keeps the accepted date equivalents and rejects unsupported dates', () => {
  for (const value of [
    '2026-12-14',
    '14 December 2026',
    'Dec 14, 2026',
    '14 Dec. 2026',
    'December 14th, 2026',
    '14th December, 2026',
    'DECEMBER\n14,\t2026',
  ]) {
    assert.equal(
      checkChatTaskCodeGate(`Maya Okafor. ${value}.`, owner, date).passed,
      true,
      value,
    )
  }
  for (const value of [
    '2026-12-15',
    'December 15, 2026',
    'December 14, 2027',
    'November 14, 2026',
    'December 140, 2026',
    'December 14, 20260',
    '2026-12-140',
    '12/14/2026',
  ]) {
    assert.equal(
      checkChatTaskCodeGate(`Maya Okafor. ${value}.`, owner, date).passed,
      false,
      value,
    )
  }
  assert.equal(
    checkChatTaskCodeGate(
      'Maya Okafor owns Lark. The project is scheduled for December 14, 2026.',
      owner,
      date,
    ).passed,
    true,
  )
})

it('uses Jev only when the code gate passes and keeps the 14-case outcomes', async () => {
  let jevCalls = 0
  for (const example of uploadedBriefAnswerCases) {
    const probability =
      'mayBeUnsure' in example && example.mayBeUnsure
        ? 0.4
        : example.expected === 'pass'
          ? 0.9
          : 0.02
    const result = await gradeChatTask({
      task: uploadedBriefTask,
      threadId: '00000000-0000-4000-8000-000000000001',
      response: example.answer,
      deadlineAt: Date.now() + 5_000,
      credentials: { accountId: 'account-test', token: 'token-test' },
      fetch: async () => {
        jevCalls += 1
        return jevResponse(probability)
      },
    })

    if ('mayBeUnsure' in example && example.mayBeUnsure) {
      assert.ok(result.isErr(), example.id)
      const error = result.match({
        ok: () => assert.fail(`Expected an unsure grade for ${example.id}.`),
        err: (value) => value,
      })
      assert.equal(error.invalidReason, 'grader_unsure', example.id)
      const report = createInvalidChatTrialReport({
        task: {
          definition: uploadedBriefTask,
          filename: 'brief.md',
          mediaType: 'text/markdown',
          contents: '',
        },
        identity: createTrialIdentity({
          taskId: uploadedBriefTask.taskId,
          taskVersion: uploadedBriefTask.version,
        }),
        configuration: {
          baseUrl: 'http://localhost:3000/',
          workspaceId: '00000000-0000-4000-8000-000000000002',
          agentId: '00000000-0000-4000-8000-000000000003',
          deadlineMs: 1_000,
          pollIntervalMs: 100,
        },
        error,
      })
      assert.equal(report.outcome, 'invalid')
      if (report.outcome === 'invalid') {
        assert.equal(report.checks[0]?.details?.kind, 'jev_scored')
        assert.equal(report.checks[0]?.details?.probability, 0.4)
        assert.equal(report.checks[0]?.details?.modelVersion, 'jev-1.13.0')
      }
      continue
    }

    assert.ok(result.isOk(), example.id)
    assert.equal(
      result.unwrap()[0]?.passed,
      example.expected === 'pass',
      example.id,
    )
    if (!example.codeGate) {
      assert.equal(result.unwrap()[0]?.details?.kind, 'code_gate_rejected')
    } else {
      assert.equal(result.unwrap()[0]?.details?.kind, 'jev_scored')
    }
  }
  assert.equal(
    jevCalls,
    uploadedBriefAnswerCases.filter((item) => item.codeGate).length,
  )
})

it('uses separate pass, fail, and unsure thresholds', () => {
  assert.equal(jevVerdict(0.7), 'pass')
  assert.equal(jevVerdict(0.1), 'fail')
  assert.equal(jevVerdict(0.4), 'unsure')
})

it('marks a Jev version mismatch invalid and keeps its details in the report', async () => {
  const result = await gradeChatTask({
    task: uploadedBriefTask,
    threadId: '00000000-0000-4000-8000-000000000001',
    response: uploadedBriefAnswerCases[0].answer,
    deadlineAt: Date.now() + 5_000,
    credentials: { accountId: 'account-test', token: 'token-test' },
    fetch: async () =>
      Response.json({
        ...jevResponseFixture,
        result: {
          ...jevResponseFixture.result,
          result: {
            ...jevResponseFixture.result.result,
            model: 'jev-1.14.0',
            answers: {
              ...jevResponseFixture.result.result.answers,
              states_both_facts: {
                ...jevResponseFixture.result.result.answers.states_both_facts,
                noul: 0.9,
              },
            },
          },
        },
      }),
  })
  const error = result.match({
    ok: () => assert.fail('Expected the Jev version mismatch.'),
    err: (value) => value,
  })
  assert.equal(error.invalidReason, 'grader_unavailable')
  const report = createInvalidChatTrialReport({
    task: {
      definition: uploadedBriefTask,
      filename: 'brief.md',
      mediaType: 'text/markdown',
      contents: '',
    },
    identity: createTrialIdentity({
      taskId: uploadedBriefTask.taskId,
      taskVersion: uploadedBriefTask.version,
    }),
    configuration: {
      baseUrl: 'http://localhost:3000/',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      agentId: '00000000-0000-4000-8000-000000000003',
      deadlineMs: 1_000,
      pollIntervalMs: 100,
    },
    error,
  })
  assert.equal(report.outcome, 'invalid')
  if (report.outcome === 'invalid') {
    assert.equal(report.checks[0]?.details?.kind, 'jev_unavailable')
    assert.equal(report.checks[0]?.details?.reason, 'model_version_mismatch')
    assert.equal(report.checks[0]?.details?.modelVersion, 'jev-1.14.0')
    assert.equal(report.checks[0]?.details?.probability, 0.9)
  }
})

it('reports missing Jev credentials as grader unavailable', async () => {
  const result = await gradeChatTask({
    task: uploadedBriefTask,
    threadId: '00000000-0000-4000-8000-000000000001',
    response: uploadedBriefAnswerCases[0].answer,
    deadlineAt: Date.now() + 5_000,
    credentials: { accountId: '', token: '' },
  })
  assertUnavailableReason(result, 'missing_credentials')
})

it('reports an expired Jev deadline as grader unavailable', async () => {
  const result = await gradeChatTask({
    task: uploadedBriefTask,
    threadId: '00000000-0000-4000-8000-000000000001',
    response: uploadedBriefAnswerCases[0].answer,
    deadlineAt: Date.now() - 1,
    credentials: { accountId: 'account-test', token: 'token-test' },
  })
  assertUnavailableReason(result, 'deadline_expired')
})

function assertUnavailableReason(
  result: Awaited<ReturnType<typeof gradeChatTask>>,
  reason: 'missing_credentials' | 'deadline_expired',
): void {
  const error = result.match({
    ok: () => assert.fail('Expected the Jev grader to be unavailable.'),
    err: (value) => value,
  })
  assert.equal(error.invalidReason, 'grader_unavailable')
  const report = createInvalidChatTrialReport({
    task: {
      definition: uploadedBriefTask,
      filename: 'brief.md',
      mediaType: 'text/markdown',
      contents: '',
    },
    identity: createTrialIdentity({
      taskId: uploadedBriefTask.taskId,
      taskVersion: uploadedBriefTask.version,
    }),
    configuration: {
      baseUrl: 'http://localhost:3000/',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      agentId: '00000000-0000-4000-8000-000000000003',
      deadlineMs: 1_000,
      pollIntervalMs: 100,
    },
    error,
  })
  assert.equal(report.outcome, 'invalid')
  assert.equal(report.invalidReason, 'grader_unavailable')
  if (report.outcome === 'invalid') {
    assert.equal(report.checks[0]?.details?.kind, 'jev_unavailable')
    assert.equal(report.checks[0]?.details?.reason, reason)
  }
}

function jevResponse(probability: number): Response {
  return Response.json({
    ...jevResponseFixture,
    result: {
      ...jevResponseFixture.result,
      result: {
        ...jevResponseFixture.result.result,
        answers: {
          ...jevResponseFixture.result.result.answers,
          states_both_facts: {
            ...jevResponseFixture.result.result.answers.states_both_facts,
            noul: probability,
          },
        },
      },
    },
  })
}
