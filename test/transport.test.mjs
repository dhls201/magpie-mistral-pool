import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { createTransport } from '../src/transport.mjs'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const PROXY_ENV_KEYS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
]

// A developer machine often exports a proxy (Clash, etc). Tests that care
// about the lookup must start from a clean slate and put everything back,
// including variables they never touched themselves.
async function withCleanProxyEnv(run) {
  const saved = new Map(PROXY_ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const key of PROXY_ENV_KEYS) delete process.env[key]
  try {
    return await run()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('first-output timeout fires before any header arrives', async () => {
  const transport = createTransport({
    firstOutputMs: 25,
    idleMs: 5_000,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      }),
  })
  await assert.rejects(transport.fetch('http://mock/v1/chat/completions', {}), (error) => {
    assert.equal(error.code, 'TRANSPORT_TIMEOUT_FIRST_OUTPUT')
    assert.equal(error.phase, 'first-output')
    return true
  })
})

test('stream idle timeout errors the consumer instead of hanging', async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: one\n\n'))
    },
  })
  const transport = createTransport({
    fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    firstOutputMs: 1_000,
    idleMs: 30,
  })
  const response = await transport.fetch('http://mock/v1/chat/completions', {})
  const reader = response.body.getReader()
  const first = await reader.read()
  assert.equal(decoder.decode(first.value), 'data: one\n\n')
  await assert.rejects(reader.read(), (error) => {
    assert.equal(error.code, 'TRANSPORT_TIMEOUT_IDLE')
    assert.equal(error.phase, 'stream-idle')
    return true
  })
})

test('a slow but live stream is not killed', async () => {
  const body = new ReadableStream({
    async start(controller) {
      for (const chunk of ['a', 'b', 'c']) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  const transport = createTransport({
    fetchImpl: async () => new Response(body),
    firstOutputMs: 1_000,
    idleMs: 200,
  })
  const response = await transport.fetch('http://mock/v1/chat/completions', {})
  assert.equal(await response.text(), 'abc')
})

test('the caller signal aborts a request still waiting for headers', async () => {
  const transport = createTransport({
    firstOutputMs: 5_000,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      }),
  })
  const controller = new AbortController()
  const pending = transport.fetch('http://mock', { signal: controller.signal })
  setTimeout(() => controller.abort(new DOMException('stop', 'AbortError')), 10)
  await assert.rejects(pending, (error) => error.name === 'AbortError')
})

test('a caller abort after headers errors the body', async () => {
  const controller = new AbortController()
  const body = new ReadableStream({
    start(streamController) {
      streamController.enqueue(encoder.encode('x'))
    },
  })
  const transport = createTransport({
    fetchImpl: async () => new Response(body),
    firstOutputMs: 1_000,
    idleMs: 5_000,
  })
  const response = await transport.fetch('http://mock', { signal: controller.signal })
  const reader = response.body.getReader()
  await reader.read()
  setTimeout(() => controller.abort(new DOMException('stop', 'AbortError')), 10)
  await assert.rejects(reader.read(), (error) => error.name === 'AbortError')
})

test('a connection reset is classified and not retried by default', async () => {
  const transport = createTransport({
    fetchImpl: async () => {
      const error = new Error('socket hang up')
      error.code = 'ECONNRESET'
      throw error
    },
  })
  await assert.rejects(transport.fetch('http://mock', {}), (error) => error.code === 'TRANSPORT_RESET')
})

test('a pre-first-byte reset can be retried when asked', async () => {
  let calls = 0
  const transport = createTransport({
    maxRetriesBeforeFirstByte: 1,
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) {
        const error = new Error('socket hang up')
        error.code = 'ECONNRESET'
        throw error
      }
      return new Response('ok')
    },
  })
  const response = await transport.fetch('http://mock', {})
  assert.equal(await response.text(), 'ok')
  assert.equal(calls, 2)
})

test('a real HTTP SSE response is passed through chunk by chunk', async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: one\n\n')
    setTimeout(() => {
      response.write('data: two\n\n')
      response.end()
    }, 40)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    const transport = createTransport({ firstOutputMs: 2_000, idleMs: 1_000 })
    const response = await transport.fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(response.status, 200)
    const reader = response.body.getReader()
    const first = await reader.read()
    const firstText = decoder.decode(first.value)
    assert.match(firstText, /data: one/)
    assert.doesNotMatch(firstText, /data: two/)
    let rest = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      rest += decoder.decode(value)
    }
    assert.match(rest, /data: two/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('undici agents disable their own 300s timeouts so 720s can be spent', async () => {
  const seen = []
  class Agent {
    constructor(options) {
      seen.push({ kind: 'agent', options })
    }
  }
  class ProxyAgent {
    constructor(options) {
      seen.push({ kind: 'proxy', options })
    }
  }
  const undiciLoader = async () => ({ Agent, ProxyAgent, fetch: async () => new Response('ok') })

  // The probe keeps the Windows registry out of the picture: a machine with
  // WinINET switched on must not turn this into a ProxyAgent test.
  await withCleanProxyEnv(async () => {
    const transport = createTransport({ undiciLoader, proxyProbe: () => undefined })
    assert.equal(await (await transport.fetch('http://mock', {})).text(), 'ok')
  })
  assert.equal(seen[0].kind, 'agent')
  assert.equal(seen[0].options.headersTimeout, 0)
  assert.equal(seen[0].options.bodyTimeout, 0)
  assert.equal(seen[0].options.connect.keepAlive, true)
})

test('an HTTPS_PROXY in the environment selects a ProxyAgent', async () => {
  const seen = []
  class Agent {
    constructor(options) {
      seen.push({ kind: 'agent', options })
    }
  }
  class ProxyAgent {
    constructor(options) {
      seen.push({ kind: 'proxy', options })
    }
  }
  const undiciLoader = async () => ({ Agent, ProxyAgent, fetch: async () => new Response('ok') })

  // No NODE_USE_ENV_PROXY gate any more, and a non-default port on purpose so
  // the assertion proves the value is read instead of assumed.
  await withCleanProxyEnv(async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7891'
    const transport = createTransport({ undiciLoader, proxyProbe: () => undefined })
    await transport.fetch('http://mock', {})
  })
  assert.equal(seen[0].kind, 'proxy')
  assert.equal(seen[0].options.uri, 'http://127.0.0.1:7891')
  assert.equal(seen[0].options.headersTimeout, 0)
})

test('a pre-aborted caller signal rejects before calling fetchImpl', async () => {
  let called = false
  const transport = createTransport({
    fetchImpl: async () => {
      called = true
      return new Response('ok')
    },
  })
  const controller = new AbortController()
  controller.abort(new DOMException('already stopped', 'AbortError'))
  await assert.rejects(
    transport.fetch('http://mock', { signal: controller.signal }),
    (error) => error.name === 'AbortError' && error.message === 'already stopped',
  )
  assert.equal(called, false)
})

test('a pre-resolved direct choice is not re-read from the environment', async () => {
  const seen = []
  class Agent {
    constructor(options) {
      seen.push({ kind: 'agent', options })
    }
  }
  class ProxyAgent {
    constructor(options) {
      seen.push({ kind: 'proxy', options })
    }
  }
  const undiciLoader = async () => ({ Agent, ProxyAgent, fetch: async () => new Response('ok') })
  const logs = []

  // proxyUrl: "none" becomes {proxy: undefined} in the plugin, and that
  // decision must survive: neither HTTPS_PROXY nor the system settings may
  // switch the proxy back on behind the user's back.
  await withCleanProxyEnv(async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7893'
    const transport = createTransport({
      resolvedProxy: { proxy: undefined, bypass: [] },
      undiciLoader,
      proxyProbe: () => '127.0.0.1:7894',
      logger: (level, message) => logs.push(`${level}: ${message}`),
    })
    assert.equal(await (await transport.fetch('http://api.mock/api/vibe/whoami', {})).text(), 'ok')
  })

  assert.equal(seen.length, 1)
  assert.equal(seen[0].kind, 'agent')
  assert.deepEqual(logs, [])
})

test('a pre-resolved proxy reaches the ProxyAgent without a second lookup', async () => {
  const seen = []
  class Agent {
    constructor(options) {
      seen.push({ kind: 'agent', options })
    }
  }
  class ProxyAgent {
    constructor(options) {
      seen.push({ kind: 'proxy', options })
    }
  }
  const undiciLoader = async () => ({ Agent, ProxyAgent, fetch: async () => new Response('ok') })
  let probed = 0

  await withCleanProxyEnv(async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7895'
    const transport = createTransport({
      resolvedProxy: { proxy: 'http://127.0.0.1:7896', bypass: ['bypass.example'] },
      undiciLoader,
      proxyProbe: () => {
        probed += 1
        return undefined
      },
    })
    await transport.fetch('http://api.mock/v1/chat/completions', { method: 'POST', body: '{}' })
    await transport.fetch('http://bypass.example/v1/chat/completions', { method: 'POST', body: '{}' })
  })

  assert.equal(probed, 0)
  assert.deepEqual(seen.map((entry) => entry.kind), ['proxy', 'agent'])
  assert.equal(seen[0].options.uri, 'http://127.0.0.1:7896')
})

test('a transport failure names the channel that hit it', async () => {
  const logs = []
  const transport = createTransport({
    fetchImpl: async () => {
      const error = new Error('socket hang up')
      error.code = 'ECONNRESET'
      throw error
    },
    logger: (level, message) => logs.push(`${level}: ${message}`),
  })
  await assert.rejects(
    transport.fetch('http://mock/v1/chat/completions', {}, { label: 'direct' }),
    (error) => error.code === 'TRANSPORT_RESET',
  )
  assert.deepEqual(logs, [
    'warn: direct: request failed before headers: TRANSPORT_RESET (Connection reset: socket hang up)',
  ])
})

test('a mid-reply stream reset is logged with elapsed time and bytes', async () => {
  const logs = []
  const chunk = encoder.encode('data: one\n\n')
  let pulled = false
  const body = new ReadableStream({
    pull(controller) {
      if (pulled) {
        const error = new Error('socket hang up')
        error.code = 'ECONNRESET'
        controller.error(error)
        return
      }
      pulled = true
      controller.enqueue(chunk)
    },
  })
  const transport = createTransport({
    fetchImpl: async () => new Response(body),
    firstOutputMs: 1_000,
    idleMs: 5_000,
    logger: (level, message) => logs.push(`${level}: ${message}`),
  })
  const response = await transport.fetch('http://mock/v1/chat/completions', {}, { label: 'direct' })
  const reader = response.body.getReader()
  assert.equal(decoder.decode((await reader.read()).value), 'data: one\n\n')
  await assert.rejects(reader.read(), (error) => error.code === 'TRANSPORT_RESET')
  assert.equal(logs.length, 1)
  assert.match(
    logs[0],
    new RegExp(
      `^warn: direct: stream broke mid-reply after \\d+ms \\(${chunk.byteLength} bytes forwarded\\): TRANSPORT_RESET \\(Connection reset: socket hang up\\)$`,
    ),
  )
})

test('an idle stream logs the channel and byte count before failing', async () => {
  const logs = []
  const chunk = encoder.encode('data: one\n\n')
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(chunk)
    },
  })
  const transport = createTransport({
    fetchImpl: async () => new Response(body),
    firstOutputMs: 1_000,
    idleMs: 25,
    logger: (level, message) => logs.push(`${level}: ${message}`),
  })
  const response = await transport.fetch('http://mock/v1/chat/completions', {}, { label: 'control-plane' })
  const reader = response.body.getReader()
  await reader.read()
  await assert.rejects(reader.read(), (error) => error.code === 'TRANSPORT_TIMEOUT_IDLE')
  assert.deepEqual(logs, [
    `warn: control-plane: stream idle for 25ms after ${chunk.byteLength} bytes`,
  ])
})

test('a caller abort before headers is not logged as a transport failure', async () => {
  const logs = []
  const transport = createTransport({
    firstOutputMs: 5_000,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      }),
    logger: (level, message) => logs.push(`${level}: ${message}`),
  })
  const controller = new AbortController()
  const pending = transport.fetch(
    'http://mock/v1/chat/completions',
    { signal: controller.signal },
    { label: 'direct' },
  )
  setTimeout(() => controller.abort(new DOMException('stop', 'AbortError')), 10)
  await assert.rejects(pending, (error) => error.name === 'AbortError')
  assert.deepEqual(logs, [])
})

test('a caller abort mid-stream is not logged as a transport failure', async () => {
  const logs = []
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('x'))
    },
  })
  const transport = createTransport({
    fetchImpl: async () => new Response(body),
    firstOutputMs: 1_000,
    idleMs: 5_000,
    logger: (level, message) => logs.push(`${level}: ${message}`),
  })
  const controller = new AbortController()
  const response = await transport.fetch(
    'http://mock/v1/chat/completions',
    { signal: controller.signal },
    { label: 'direct' },
  )
  const reader = response.body.getReader()
  await reader.read()
  setTimeout(() => controller.abort(new DOMException('stop', 'AbortError')), 10)
  await assert.rejects(reader.read(), (error) => error.name === 'AbortError')
  assert.deepEqual(logs, [])
})
