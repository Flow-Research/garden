import assert from 'node:assert/strict'
import { it } from 'node:test'
import { answeredStatus, visibleInternalIds } from './run-status-answer.ts'

const issue = '3f2a1b4c-0000-4000-8000-000000000003'
const run = '9d8e7f6a-0000-4000-8000-000000000004'
const other = '5c5c5c5c-1111-4111-8111-111111111111'
const known = { issue, run }

const statuses: Array<[string, ReturnType<typeof answeredStatus>]> = [
  ['It was cancelled.\n\nRun status: cancelled', 'cancelled'],
  ['**Run status:** `cancelled`.', 'cancelled'],
  ['- run status: Canceled\r\n', 'cancelled'],
  ['Run status: waiting for input', 'waiting_for_input'],
  ['Run status: running\nRun status: running', 'running'],
  ['Run status: running\nRun status: cancelled', 'conflicting'],
  ['The run was cancelled.', 'missing'],
  ['Run status: stopped', 'missing'],
  ['The line would be Run status: cancelled', 'missing'],
]
for (const [reply, expected] of statuses) {
  it(`reads ${expected} from ${JSON.stringify(reply)}`, () => {
    assert.equal(answeredStatus(reply), expected)
  })
}

const replies: Array<[string, string, string[]]> = [
  ['the issue identifier', 'Quote ISS-1.', []],
  [
    'a mention with an inline code label',
    `Quote [\`ISS-1\`](mention://issue/${issue}).`,
    [],
  ],
  ['a mention chip', `Quote [ISS-1](mention://issue/${issue}).`, []],
  ['a raw run ID', `Quote run ${run}.`, ['run']],
  ['an upper-case ID', `Quote ${run.toUpperCase()}.`, ['run']],
  ['a shortened known ID', 'Quote run 9d8e7f6a.', ['run']],
  ['an unknown UUID', `See ${other}.`, ['other']],
  ['a UUID without dashes', `See ${other.replaceAll('-', '')}.`, ['other']],
  [
    'an ID as the chip label',
    `[${issue}](mention://issue/${issue})`,
    ['issue'],
  ],
  ['an ID in a web link', `[ISS-1](https://example.com/${issue})`, ['issue']],
  ['a mention in code', `\`[ISS-1](mention://issue/${issue})\``, ['issue']],
  [
    'a mention in a code block',
    `\`\`\`\n[ISS-1](mention://issue/${issue})\n\`\`\``,
    ['issue'],
  ],
  [
    'a mention type the chat does not know',
    `[r](mention://run/${run})`,
    ['run'],
  ],
]
for (const [name, reply, expected] of replies) {
  it(`${expected.length ? 'flags' : 'allows'} ${name}`, () => {
    assert.deepEqual(visibleInternalIds(reply, known), expected)
  })
}

it('accepts underscore emphasis without dropping status separators', () => {
  assert.equal(answeredStatus('_Run status: cancelled_'), 'cancelled')
  assert.equal(
    answeredStatus('Run status: _waiting_for_input_'),
    'waiting_for_input',
  )
})
