import assert from 'node:assert/strict'
import { test } from 'node:test'
import { POLL_EVERY_MS, rateLimitWaitMs, readErrorInfo, signInBaseOf, under } from '../src/signin.mjs'

const retryAfter = (value) => ({
  headers: { get: (name) => (String(name).toLowerCase() === 'retry-after' ? value : null) },
})

test('rateLimitWaitMs honours a Retry-After in seconds, capped at 30s', () => {
  assert.equal(rateLimitWaitMs(retryAfter('5')), 5_000)
  assert.equal(rateLimitWaitMs(retryAfter('1.5')), 1_500)
  // A malformed fractional hint is floored at one second, never a tight spin.
  assert.equal(rateLimitWaitMs(retryAfter('0.001')), 1_000)
  assert.equal(rateLimitWaitMs(retryAfter('600')), 30_000)
})

test('rateLimitWaitMs honours a Retry-After HTTP-date, capped at 30s', () => {
  const soon = new Date(Date.now() + 10_000).toUTCString()
  const wait = rateLimitWaitMs(retryAfter(soon))
  // toUTCString truncates to whole seconds, so allow a small margin below the ask.
  assert.ok(wait > 0 && wait <= 10_000, `wait=${wait}`)
  const far = new Date(Date.now() + 120_000).toUTCString()
  assert.equal(rateLimitWaitMs(retryAfter(far)), 30_000)
  // A date in the past is ignored; it falls through to the default back-off.
  const past = new Date(Date.now() - 10_000).toUTCString()
  assert.equal(rateLimitWaitMs(retryAfter(past), 0, 3_000), 6_000)
})

test('rateLimitWaitMs falls back to a capped exponential wait without a usable header', () => {
  assert.equal(rateLimitWaitMs({}, 0, 3_000), 6_000)
  assert.equal(rateLimitWaitMs({}, 5_000, 3_000), 10_000)
  assert.equal(rateLimitWaitMs({}, 20_000, 3_000), 30_000)
  assert.equal(rateLimitWaitMs({}, 3_000, 3_000), 6_000)
  // Malformed / zero / negative Retry-After values are ignored.
  assert.equal(rateLimitWaitMs(retryAfter('soon'), 0, 3_000), 6_000)
  assert.equal(rateLimitWaitMs(retryAfter('0'), 0, 3_000), 6_000)
  assert.equal(rateLimitWaitMs(retryAfter('-5'), 0, 3_000), 6_000)
  // No response/headers at all still yields the default derived from POLL_EVERY_MS.
  assert.equal(rateLimitWaitMs(undefined, 0, POLL_EVERY_MS), 6_000)
})

test('readErrorInfo pulls a detail and error_code from a JSON body', async () => {
  assert.deepEqual(
    await readErrorInfo({ text: async () => JSON.stringify({ detail: 'nope', error_code: 9004 }) }),
    { errorCode: 9004, detail: 'nope' },
  )
  // `detail` wins over `message` / `error`.
  assert.deepEqual(
    await readErrorInfo({ text: async () => JSON.stringify({ detail: 'D', message: 'M', error: 'E' }) }),
    { errorCode: undefined, detail: 'D' },
  )
  // `message` is used when there is no `detail`, trimmed.
  assert.deepEqual(
    await readErrorInfo({ text: async () => JSON.stringify({ message: '  hi  ' }) }),
    { errorCode: undefined, detail: 'hi' },
  )
  // A numeric string error_code is coerced to a number so `=== 9004` matches.
  assert.deepEqual(
    await readErrorInfo({ text: async () => JSON.stringify({ detail: 'x', error_code: '9004' }) }),
    { errorCode: 9004, detail: 'x' },
  )
})

test('under accepts only a same-origin path beneath the base', () => {
  assert.equal(under('https://console.mistral.ai/login?p=1', 'https://console.mistral.ai'), true)
  assert.equal(under('https://evil.example/login', 'https://console.mistral.ai'), false)
  assert.equal(under('http://console.mistral.ai/login', 'https://console.mistral.ai'), false)
  assert.equal(under('https://console.mistral.ai:8443/login', 'https://console.mistral.ai'), false)
  assert.equal(under('https://console.mistral.ai@evil.example/', 'https://console.mistral.ai'), false)
  assert.equal(under('https://user:hunter2@console.mistral.ai/login', 'https://console.mistral.ai'), false)
  assert.equal(under('https://console.mistral.ai/api/../evil', 'https://console.mistral.ai/api'), false)
  assert.equal(under('https://console.mistral.ai/api/vibe/sign-in/p1/poll', 'https://console.mistral.ai/api'), true)
  assert.equal(under('javascript:alert(1)', 'https://console.mistral.ai'), false)
  assert.equal(under('not a url', 'https://console.mistral.ai'), false)
})

test('signInBaseOf treats a lone /api as the API base, not a console path', () => {
  assert.equal(signInBaseOf('https://console.mistral.ai'), 'https://console.mistral.ai')
  assert.equal(signInBaseOf('https://console.mistral.ai/api'), 'https://console.mistral.ai')
  assert.equal(signInBaseOf('https://console.mistral.ai/api/v1'), 'https://console.mistral.ai')
  assert.equal(signInBaseOf('https://console.mistral.ai/console'), 'https://console.mistral.ai/console')
  assert.equal(under('https://console.mistral.ai/login', signInBaseOf('https://console.mistral.ai/api')), true)
})

test('readErrorInfo truncates a long detail to 200 chars', async () => {
  const info = await readErrorInfo({ text: async () => JSON.stringify({ detail: 'x'.repeat(300) }) })
  assert.equal(info.detail.length, 200)
})

test('readErrorInfo falls back to raw text or empty on failure', async () => {
  assert.deepEqual(await readErrorInfo({ text: async () => '' }), { errorCode: undefined, detail: '' })
  assert.deepEqual(
    await readErrorInfo({ text: async () => 'plain failure' }),
    { errorCode: undefined, detail: 'plain failure' },
  )
  assert.deepEqual(
    await readErrorInfo({ text: async () => { throw new Error('boom') } }),
    { errorCode: undefined, detail: '' },
  )
})
