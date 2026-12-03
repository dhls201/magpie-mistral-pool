import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const child = fileURLToPath(new URL('../fixtures/mcp-probe-child.mjs', import.meta.url))

function runInChild(variant) {
  return new Promise((resolve) => {
    const process_ = spawn(process.execPath, [child, variant], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    process_.stdout.on('data', (chunk) => { stdout += chunk })
    process_.stderr.on('data', (chunk) => { stderr += chunk })
    process_.on('exit', (code) => resolve({ code, stdout, stderr }))
  })
}

// The malformed targets below all reach the handler on Node's parser; a
// regression throws out of the async handler and kills the child (exit 1).
// Leading-space and missing-Host variants are intentionally absent: the parser
// rejects them with 400 before the handler, so they cannot prove the fix.
for (const variant of ['two-spaces', 'pct-5b-raw', 'pct-5b-fetch', 'std-with-host']) {
  test(`the MCP listener survives a malformed request target (${variant})`, async () => {
    const result = await runInChild(variant)
    assert.equal(result.code, 0, `child exited ${result.code}; stderr: ${result.stderr}`)
    assert.match(result.stdout, /BAD 400/, `expected a 400 from the malformed target, got: ${result.stdout}`)
    assert.match(result.stdout, /TOOLS 200/, `the listener stopped serving after the bad target: ${result.stdout}`)
    assert.match(result.stdout, /"tools"/)
  })
}

test('the MCP listener serves a well-formed request without a bad target (control)', async () => {
  const result = await runInChild('control')
  assert.equal(result.code, 0, `child exited ${result.code}; stderr: ${result.stderr}`)
  assert.match(result.stdout, /TOOLS 200/)
})
