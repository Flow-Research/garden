import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const head = spawnSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).stdout.trim()

/** Runs the real contract checker on a ready-for-review PR with this body. */
function runContract(body) {
  const eventPath = path.join(
    mkdtempSync(path.join(tmpdir(), 'pr-contract-')),
    'event.json',
  )
  writeFileSync(
    eventPath,
    JSON.stringify({
      pull_request: {
        title: 'Test the pull request contract',
        body,
        draft: false,
        user: { login: 'contributor' },
        base: { ref: 'dev', sha: head },
        head: { ref: 'feature', sha: head },
      },
    }),
  )
  return spawnSync(
    'node',
    ['scripts/verify-pr-contract.mjs', '--event', eventPath],
    { encoding: 'utf8' },
  )
}

const blastRadiusFailure = 'PR body needs a non-empty section: ## Blast radius'

test('the pull request template has a Blast radius section', () => {
  const template = readFileSync('.github/pull_request_template.md', 'utf8')
  assert.match(template, /^## Blast radius$/m)
})

test('a body without a Blast radius section fails', () => {
  assert.match(
    runContract('## What changed\n\nA change.\n').stderr,
    new RegExp(blastRadiusFailure),
  )
})

test('a Blast radius section with only the template comment fails', () => {
  const body =
    '## Blast radius\n\n<!-- Name what this change can affect. -->\n\n## Risk and follow-up\n\nNone.\n'
  assert.match(runContract(body).stderr, new RegExp(blastRadiusFailure))
})

test('a filled Blast radius section passes that check', () => {
  const body =
    '## Blast radius\n\nNone. Test files only.\n\n## Risk and follow-up\n\nNone.\n'
  assert.doesNotMatch(runContract(body).stderr, new RegExp(blastRadiusFailure))
})
