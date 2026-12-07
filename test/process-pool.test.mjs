import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { AcpBridge } from '../src/acp/runtime.mjs'

const fake = fileURLToPath(new URL('../fixtures/fake-pooled-acp.mjs', import.meta.url))
const url = 'https://api.mistral.ai/v1/chat/completions'
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const tools = [{ type: 'function', function: { name: 'echo', parameters: { type: 'object', properties: { marker: { type: 'string' } } } } }]

function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-pool-test-'))
  const bridge = new AcpBridge({ apiKey: 'fake-test-key', options: {
    processPoolSize: 4, vibeAcpPath: process.execPath, vibeAcpArgs: [fake],
    sourceVibeHome: join(dir, 'empty'), sessionsDir: dir, processQueueMs: 4000,
    firstOutputMs: 4000, relayAfterMs: 1000, ...options,
  } })
  t.after(async () => { await bridge.dispose(); rmSync(dir, { recursive: true, force: true }) })
  return bridge
}

function request(bridge, session, text, extra = {}, signal) {
  return bridge.fetch(url, {
    headers: { 'x-session-id': session }, signal,
    body: JSON.stringify({ model: 'mistral-medium-latest', reasoning_effort: 'high', stream: true,
      messages: [{ role: 'user', content: text }], ...extra }),
  })
}

async function collect(response) {
  const raw = await response.text()
  const frames = raw.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)))
  const text = frames.map(x => x.choices?.[0]?.delta?.content || '').join('')
  return { raw, text, frames }
}

async function until(check, timeout = 4000) {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() >= end) throw new Error('condition timed out')
    await delay(10)
  }
}

test('four prewarmed processes serve many isolated sessions without new PIDs', async t => {
  const bridge = setup(t)
  await bridge.warmup()
  const pids = new Set(bridge.stats.pool.pids)
  assert.equal(pids.size, 4)
  for (let i = 0; i < 12; i++) {
    const result = await collect(await request(bridge, `s${i}`, `MARKER_M${i}`))
    const value = JSON.parse(result.text)
    assert.equal(value.marker, `M${i}`)
    assert.equal(value.turns, 1)
    assert.ok(pids.has(value.pid))
  }
  assert.deepEqual(new Set(bridge.stats.pool.pids), pids)
})

test('the fifth request queues and all replies remain isolated', async t => {
  const bridge = setup(t)
  await bridge.warmup()
  const running = Array.from({ length: 5 }, (_, i) => request(bridge, `c${i}`, `MARKER_C${i} SLOW_REQUEST`).then(collect))
  await until(() => bridge.stats.pool.busy === 4 && bridge.stats.pool.queued === 1)
  assert.equal(bridge.stats.pool.processes, 4)
  const results = await Promise.all(running)
  results.forEach((r, i) => assert.equal(JSON.parse(r.text).marker, `C${i}`))
  assert.equal(bridge.stats.pool.queued, 0)
})

test('a queued cancellation releases its position without cancelling active sessions', async t => {
  const bridge = setup(t, { processPoolSize: 1 })
  await bridge.warmup()
  const first = request(bridge, 'busy', 'MARKER_A SLOW_REQUEST').then(collect)
  await until(() => bridge.stats.pool.busy === 1)
  const controller = new AbortController()
  const waiting = request(bridge, 'cancelled', 'MARKER_B', {}, controller.signal)
  const rejected = assert.rejects(waiting, e => e.code === 'ABORTED')
  await until(() => bridge.stats.pool.queued === 1)
  controller.abort()
  await rejected
  assert.equal(JSON.parse((await first).text).marker, 'A')
  assert.equal(JSON.parse((await collect(await request(bridge, 'next', 'MARKER_C'))).text).marker, 'C')
})

test('parked tools retain the worker and continuations bypass a queued new session', async t => {
  const bridge = setup(t, { processPoolSize: 1 })
  await bridge.warmup()
  const first = await collect(await request(bridge, 'tool', 'MARKER_T USE_TOOL', { tools }))
  const call = first.frames.flatMap(x => x.choices?.[0]?.delta?.tool_calls || [])[0]
  assert.ok(call?.id)
  const queued = request(bridge, 'other', 'MARKER_O').then(collect)
  await until(() => bridge.stats.pool.queued === 1)
  const continuation = await collect(await request(bridge, 'tool', '', { tools, messages: [
    { role: 'user', content: 'MARKER_T USE_TOOL' },
    { role: 'assistant', content: null, tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
    { role: 'tool', tool_call_id: call.id, content: 'RESULT_T' },
  ] }))
  assert.equal(JSON.parse(continuation.text).tool, 'RESULT_T')
  assert.equal(JSON.parse((await queued).text).marker, 'O')
})

test('misdirected updates and permission requests cannot reach another session', async t => {
  const bridge = setup(t, { processPoolSize: 1 })
  await bridge.warmup()
  const result = await collect(await request(bridge, 'permission', 'MARKER_P PERMISSION_CHECK'))
  assert.doesNotMatch(result.raw, /CROSS_SESSION_LEAK/)
  assert.match(JSON.parse(result.text).tool, /cancelled/)
})

test('crashed workers are removed and a later request gets a healthy replacement', async t => {
  const bridge = setup(t, { processPoolSize: 1 })
  await bridge.warmup()
  const oldPid = bridge.stats.pool.pids[0]
  await assert.rejects(request(bridge, 'crash', 'CRASH_WORKER'), e => e.code === 'ACP_CLOSED')
  const result = await collect(await request(bridge, 'recovery', 'MARKER_R'))
  assert.equal(JSON.parse(result.text).marker, 'R')
  assert.notEqual(JSON.parse(result.text).pid, oldPid)
  assert.equal(bridge.stats.pool.processes, 1)
})

test('model profile changes replace only an idle worker and preserve the cap', async t => {
  const bridge = setup(t, { processPoolSize: 1 })
  await bridge.warmup()
  const oldPid = bridge.stats.pool.pids[0]
  const result = await collect(await request(bridge, 'model', 'MARKER_M', { model: 'deepseek-v4-1-flash-1017' }))
  assert.equal(JSON.parse(result.text).marker, 'M')
  assert.notEqual(JSON.parse(result.text).pid, oldPid)
  assert.equal(bridge.stats.pool.processes, 1)
})

test('stream cancellation settles before handing the process to another conversation', async t => {
  const bridge = setup(t, { processPoolSize: 1 })
  await bridge.warmup()
  const pid = bridge.stats.pool.pids[0]
  const response = await request(bridge, 'slow', 'MARKER_A SLOW_REQUEST')
  const reader = response.body.getReader()
  await reader.read()
  await reader.cancel()
  const result = await collect(await request(bridge, 'after', 'MARKER_B'))
  assert.equal(JSON.parse(result.text).marker, 'B')
  assert.equal(JSON.parse(result.text).pid, pid)
})

test('shutdown rejects queued work and stops all owned processes', async t => {
  const bridge = setup(t, { processPoolSize: 1 })
  await bridge.warmup()
  const pid = bridge.stats.pool.pids[0]
  const response = await request(bridge, 'active', 'SLOW_REQUEST')
  const active = response.text().catch(() => {})
  const queued = request(bridge, 'queued', 'MARKER_Q')
  const rejected = assert.rejects(queued, e => e.code === 'ACP_CLOSED')
  await until(() => bridge.stats.pool.queued === 1)
  await bridge.dispose()
  await rejected
  await active
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.equal(bridge.stats.pool.processes, 0)
})

test('a worker that ignores cancellation is killed before its replacement starts', async t => {
  const bridge = setup(t, { processPoolSize: 1, cancelSettleMs: 60 })
  await bridge.warmup()
  const pid = bridge.stats.pool.pids[0]
  const response = await request(bridge, 'stuck', 'MARKER_A SLOW_REQUEST IGNORE_CANCEL')
  const reader = response.body.getReader()
  await reader.read()
  await reader.cancel()
  const result = await collect(await request(bridge, 'after-stuck', 'MARKER_B'))
  assert.equal(JSON.parse(result.text).marker, 'B')
  assert.notEqual(JSON.parse(result.text).pid, pid)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.equal(bridge.stats.pool.processes, 1)
})

test('an abandoned client tool expires and releases the only worker', async t => {
  const bridge = setup(t, { processPoolSize: 1, toolResultTtlMs: 60 })
  await bridge.warmup()
  const response = await collect(await request(bridge, 'abandoned-tool', 'MARKER_A USE_TOOL', { tools }))
  assert.match(response.raw, /tool_calls/)
  const result = await collect(await request(bridge, 'after-tool', 'MARKER_B'))
  assert.equal(JSON.parse(result.text).marker, 'B')
  assert.equal(bridge.stats.pool.queued, 0)
})

test('non-streaming calls release workers and retain conversation affinity', async t => {
  const bridge = setup(t, { processPoolSize: 1 })
  await bridge.warmup()
  const first = await (await request(bridge, 'json', 'MARKER_J', { stream: false })).json()
  const value = JSON.parse(first.choices[0].message.content)
  assert.equal(value.marker, 'J')
  const second = await (await request(bridge, 'json', '', { stream: false, messages: [
    { role: 'user', content: 'MARKER_J' },
    { role: 'assistant', content: first.choices[0].message.content },
    { role: 'user', content: 'Recall the marker.' },
  ] })).json()
  const next = JSON.parse(second.choices[0].message.content)
  assert.equal(next.marker, 'J')
  assert.equal(next.turns, 2)
  assert.equal(next.pid, value.pid)
  assert.equal(bridge.stats.pool.busy, 0)
})

test('dispose during prewarm stops every starting process', async t => {
  const bridge = setup(t)
  const warming = bridge.warmup()
  await delay(5)
  const pids = bridge.stats.pool.pids
  await bridge.dispose()
  await warming
  assert.equal(bridge.stats.pool.processes, 0)
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('a failed non-streaming request cannot hand a resetting session to queued work', async t => {
  const bridge = setup(t, { processPoolSize: 1 })
  await bridge.warmup()
  const failed = assert.rejects(request(bridge, 'fails', 'SLOW_REQUEST FAIL_REQUEST', { stream: false }))
  await until(() => bridge.stats.pool.busy === 1)
  const next = request(bridge, 'queued-after-error', 'MARKER_N', { stream: false })
  await until(() => bridge.stats.pool.queued === 1)
  await failed
  const result = await (await next).json()
  assert.equal(JSON.parse(result.choices[0].message.content).marker, 'N')
  assert.equal(bridge.stats.pool.processes, 1)
  assert.equal(bridge.stats.pool.busy, 0)
})

test('releasing an idle conversation closes its ACP session while retaining the process', async t => {
  const bridge = setup(t, { processPoolSize: 1 })
  await bridge.warmup()
  await collect(await request(bridge, 'idle', 'MARKER_OLD'))
  const conv = [...bridge.conversations.values()][0]
  const worker = conv.worker
  const pid = worker.child.pid
  assert.ok(worker.sessionId)
  bridge.processPool.detach(conv)
  assert.equal(worker.busy, true)
  await until(() => !worker.busy)
  assert.equal(worker.sessionId, undefined)
  assert.equal(conv.alive, false)
  const result = JSON.parse((await collect(await request(bridge, 'fresh', 'MARKER_NEW'))).text)
  assert.equal(result.marker, 'NEW')
  assert.equal(result.turns, 1)
  assert.equal(result.pid, pid)
})

test('queue timeout leaves occupied workers healthy', async t => {
  const bridge = setup(t, { processPoolSize: 1, processQueueMs: 60 })
  await bridge.warmup()
  const pid = bridge.stats.pool.pids[0]
  const first = request(bridge, 'busy-timeout', 'MARKER_A SLOW_REQUEST').then(collect)
  await until(() => bridge.stats.pool.busy === 1)
  await assert.rejects(request(bridge, 'timeout', 'MARKER_B'), e => e.code === 'TIMEOUT')
  assert.equal(JSON.parse((await first).text).marker, 'A')
  const next = JSON.parse((await collect(await request(bridge, 'after-timeout', 'MARKER_C'))).text)
  assert.equal(next.marker, 'C')
  assert.equal(next.pid, pid)
})

test('configured startup timeout bounds initialization and cleans up the worker', async t => {
  const bridge = setup(t, { processPoolSize: 1, processStartMs: 1 })
  const result = await bridge.warmup()
  assert.equal(result[0].status, 'rejected')
  assert.match(result[0].reason.message, /initialize: no response within 1ms/)
  assert.equal(bridge.stats.pool.processes, 0)
})

test('configured session timeout bounds prewarm and cleans up the worker', async t => {
  const bridge = setup(t, { processPoolSize: 1, sessionOpenMs: 5, vibeAcpArgs: [fake, '--slow-session'] })
  const result = await bridge.warmup()
  assert.equal(result[0].status, 'rejected')
  assert.match(result[0].reason.message, /session\/new: no response within 5ms/)
  assert.equal(bridge.stats.pool.processes, 0)
})
