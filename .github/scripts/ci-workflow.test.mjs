import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const workflow = readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8')
// Run the actual inline step, so the test cannot drift from the workflow.
const step = workflow.split('      - name: Detect changed paths\n')[1]
assert.ok(step, 'CI must keep its changed-path step')
const script = step.split('        run: |\n')[1].split('\n\n  node:')[0]
  .split('\n').map((line) => line.slice(10)).join('\n')

function detect(eventName, changedPath) {
  const directory = mkdtempSync(join(tmpdir(), 'brain-ci-paths-'))
  // Fixed identity and no user config: the test must not depend on the machine.
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'ci',
    GIT_AUTHOR_EMAIL: 'ci@example.invalid',
    GIT_COMMITTER_NAME: 'ci',
    GIT_COMMITTER_EMAIL: 'ci@example.invalid',
  }
  const git = (...args) => execFileSync('git', args, { cwd: directory, env, encoding: 'utf8' }).trim()
  try {
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    const base = git('rev-parse', 'HEAD')
    execFileSync('mkdir', ['-p', join(directory, changedPath, '..')])
    writeFileSync(join(directory, changedPath), 'changed')
    git('add', '.')
    git('commit', '-q', '-m', 'change')
    const output = join(directory, 'output')
    execFileSync('bash', ['-c', script], {
      cwd: directory,
      env: { ...env, EVENT_NAME: eventName, BASE_SHA: base, GITHUB_SHA: git('rev-parse', 'HEAD'), GITHUB_OUTPUT: output },
    })
    return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split('=')))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('a docs-only push to master still runs every job, because release trusts that run', () => {
  assert.deepEqual(detect('push', 'docs/README.md'), {
    node: 'true', rust_fmt: 'true', rust_core: 'true', rust_desktop: 'true',
  })
})

test('pull requests skip jobs their paths cannot affect', () => {
  assert.deepEqual(detect('pull_request', 'docs/README.md'), {
    node: 'false', rust_fmt: 'false', rust_core: 'false', rust_desktop: 'false',
  })
})

test('a brain skill change runs the CLI tests that lint the skill', () => {
  assert.equal(detect('pull_request', 'skills/brain/SKILL.md').rust_core, 'true')
})
