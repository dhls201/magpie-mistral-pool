import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

const sessions = new Map()
const callbacks = new Map()
let nextId = 1
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const reply = (id, result) => send({ id, result })
const emit = (sessionId, text) => send({ method: 'session/update', params: {
  sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
} })
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function callTool(session, name, args) {
  const server = session.server
  const headers = Object.fromEntries((server.headers || []).map(h => [h.name, h.value]))
  headers['content-type'] = 'application/json'
  const response = await fetch(server.url, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }),
  })
  const text = await response.text()
  const frames = text.split('\n').filter(s => s.startsWith('data: '))
  return JSON.parse(frames.at(-1).slice(6)).result?.content?.[0]?.text
}

async function handle(message) {
  const { id, method, params = {} } = message
  if (!method) {
    callbacks.get(id)?.(message.result)
    callbacks.delete(id)
    return
  }
  if (method === 'initialize') {
    await delay(15)
    reply(id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } })
    return
  }
  if (method === 'session/new') {
    if (process.argv.includes('--slow-session')) await delay(100)
    const sessionId = randomUUID()
    sessions.set(sessionId, { server: params.mcpServers?.[0], marker: '', turns: 0, cancelled: false })
    reply(id, { sessionId, configOptions: [] })
    return
  }
  const session = sessions.get(params.sessionId)
  if (method === 'session/close') {
    sessions.delete(params.sessionId)
    reply(id, {})
    return
  }
  if (!session) {
    send({ id, error: { code: -32602, message: 'Unknown session' } })
    return
  }
  if (method === 'session/cancel') {
    session.cancelled = true
    return
  }
  if (method === 'session/prompt') {
    session.turns += 1
    session.cancelled = false
    const text = params.prompt.map(p => p.text || '').join('\n')
    const marker = /MARKER_([A-Z0-9]+)/.exec(text)?.[1]
    session.marker ||= marker || 'NONE'
    if (text.includes('CRASH_WORKER')) process.exit(2)
    if (text.includes('SLOW_REQUEST')) {
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
        sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'waiting' },
      } } })
      for (let i = 0; i < 40 && !session.cancelled; i++) await delay(10)
    }
    if (text.includes('IGNORE_CANCEL')) await delay(2000)
    if (text.includes('FAIL_REQUEST')) {
      send({ id, error: { code: -32603, message: 'Synthetic upstream failure' } })
      return
    }
    let tool = ''
    if (text.includes('USE_TOOL')) tool = await callTool(session, 'echo', { marker: session.marker })
    if (text.includes('PERMISSION_CHECK')) {
      const requestId = nextId++
      const answer = new Promise(resolve => callbacks.set(requestId, resolve))
      send({ id: requestId, method: 'session/request_permission', params: {
        sessionId: 'wrong-session', toolCall: { name: 'run_typescript' },
        options: [{ kind: 'allow_once', optionId: 'allow' }],
      } })
      tool = JSON.stringify(await answer)
      emit('wrong-session', 'CROSS_SESSION_LEAK')
    }
    emit(params.sessionId, JSON.stringify({ marker: session.marker, turns: session.turns, tool, pid: process.pid }))
    reply(id, { stopReason: 'end_turn', usage: { inputTokens: session.turns * 100, outputTokens: session.turns * 10 } })
  }
}

createInterface({ input: process.stdin }).on('line', line => {
  void handle(JSON.parse(line)).catch(error => send({ id: JSON.parse(line).id, error: { code: -32603, message: error.message } }))
})
process.once('SIGTERM', () => process.exit(0))
