/** Two real stdio clients racing for one ephemeral loopback listener. */
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { WebSocket } from 'ws'

const listener = createServer().listen(0, '127.0.0.1')
await once(listener, 'listening')
const port = listener.address().port
await new Promise(resolve => listener.close(resolve))
const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url))
const clients = [1, 2].map(i => new Client({ name: 'test-' + i, version: '1' }))
const transports = clients.map(() => new StdioClientTransport({
  command: process.execPath, args: [entry, '--port', String(port)], stderr: 'inherit',
}))
let ws
try {
  await Promise.all(clients.map((client, i) => client.connect(transports[i])))
  ws = new WebSocket('ws://127.0.0.1:' + port + '/ext/bridge', { origin: 'chrome-extension://test' })
  await once(ws, 'open')
  ws.send(JSON.stringify({ t: 'hello', token: '', caps: { textOnly: true, snapshotMaxChars: 32000, maxInteractiveItems: 60 } }))
  assert.equal(JSON.parse((await once(ws, 'message'))[0]).caps.gateway, false)
  const closed = []
  ws.on('message', data => {
    const frame = JSON.parse(data)
    if (frame.t === 'event' && frame.frame.method === 'mcp.session.closed') closed.push(frame.frame.payload.sessionId)
    if (frame.t === 'tool.call') ws.send(JSON.stringify({ t: 'tool.result', id: frame.id, ok: true, result: { text: frame.sessionId } }))
  })
  const snapshot = async client => {
    const result = await client.callTool({ name: 'browser_snapshot', arguments: {} })
    assert.ok(!result.isError)
    return result.content[0].text
  }
  const [a, b] = await Promise.all(clients.map(snapshot))
  assert.ok(a && b && a !== b)
  await clients[0].close()
  assert.equal(await snapshot(clients[1]), b)
  for (let i = 0; i < 30 && !closed.includes(a); i++) await sleep(30)
  assert.deepEqual(closed, [a])
  await clients[1].close()
  await sleep(1200)
  assert.equal(ws.readyState, WebSocket.CLOSED)
  const check = createServer().listen(port, '127.0.0.1')
  await once(check, 'listening')
  check.close()
  console.log('Two isolated MCP clients, independent close and listener release passed')
} finally {
  ws?.terminate()
  await Promise.allSettled(clients.map(client => client.close()))
}
