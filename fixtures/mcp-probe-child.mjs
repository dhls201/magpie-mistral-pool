// Runs in its own process: the malformed-target path throws out of an async
// handler, so a regression kills this process (exit 1) instead of failing an
// assertion. No unhandledRejection handler is installed on purpose.
import net from 'node:net'
import { McpBridge } from '../src/acp/mcp.mjs'

const variant = process.argv[2]

function rawRequest(port, text) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text))
    let data = ''
    socket.on('data', (chunk) => { data += chunk })
    socket.on('close', () => resolve(data))
    socket.on('error', () => resolve(data))
    socket.setTimeout(3_000, () => { socket.destroy(); resolve(data) })
  })
}

const bridge = new McpBridge({
  listTools: () => [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }],
  callTool: async () => ({ content: [] }),
})
await bridge.start()
const tenant = 'tenant-1'
const secret = bridge.mountSession(tenant)
const port = bridge.port

let status = '(no response)'
if (variant === 'control') {
  status = 'skipped'
} else if (variant === 'pct-5b-fetch') {
  try {
    const response = await fetch(`http://127.0.0.1:${port}//%5B`)
    status = String(response.status)
    await response.text().catch(() => {})
  } catch {
    status = 'fetch threw'
  }
} else {
  const lines = {
    'two-spaces': 'GET  //[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
    'std-with-host': 'GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
    'pct-5b-raw': 'GET //%5B HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
  }
  const data = await rawRequest(port, lines[variant])
  const match = /HTTP\/1\.\d (\d{3})/.exec(data)
  status = match ? match[1] : (data.split(/\r?\n/)[0] || '(no response)')
}
if (variant !== 'control') process.stdout.write(`BAD ${status}\n`)

// The listener must still serve a well-formed, authenticated request.
const response = await fetch(`http://127.0.0.1:${port}/mcp/${tenant}`, {
  method: 'POST',
  headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
})
const text = await response.text()
process.stdout.write(`TOOLS ${response.status} ${text}\n`)
await bridge.close()
