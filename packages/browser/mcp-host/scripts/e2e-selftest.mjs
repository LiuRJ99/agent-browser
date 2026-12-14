#!/usr/bin/env node
/**
 * End-to-end self-test with a fake extension.
 *
 * Starts the real compiled MCP server over stdio, dials its WebSocket as a
 * fake Chrome extension, lists tools through MCP, and round-trips one
 * browser_snapshot. It does not touch a real browser or DSH.
 */

import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { WebSocket } from 'ws'

const PORT = Number(process.env.DSH_MCP_SELFTEST_PORT ?? 43193)
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url))
const CAPS = { textOnly: true, snapshotMaxChars: 32_000, maxInteractiveItems: 60 }

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

async function connectFakeExtension() {
  let lastError
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ext/bridge`, {
        origin: 'chrome-extension://dsh-browser-mcp-selftest',
      })
      await new Promise((resolve, reject) => {
        socket.once('open', resolve)
        socket.once('error', reject)
      })
      return socket
    } catch (error) {
      lastError = error
      await sleep(100)
    }
  }
  throw lastError ?? new Error('could not connect the fake extension')
}

function nextFrame(socket, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('timed out waiting for a bridge frame')) }, 3_000)
    const onMessage = (data) => {
      const frame = JSON.parse(String(data))
      if (predicate(frame)) { cleanup(); resolve(frame) }
    }
    const onClose = (code) => { cleanup(); reject(new Error(`socket closed: ${code}`)) }
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('message', onMessage)
      socket.off('close', onClose)
    }
    socket.on('message', onMessage)
    socket.on('close', onClose)
  })
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [ENTRY, '--port', String(PORT)],
  stderr: 'inherit',
})
const client = new Client({ name: 'dsh-browser-mcp-e2e-selftest', version: '0.1.0' })

let socket
try {
  await client.connect(transport)
  socket = await connectFakeExtension()
  socket.send(JSON.stringify({ t: 'hello', token: '', caps: CAPS }))
  const helloOk = await nextFrame(socket, (frame) => frame.t === 'hello.ok')
  socket.on('message', (data) => {
    const frame = JSON.parse(String(data))
    if (frame.t === 'ping') socket.send(JSON.stringify({ t: 'pong' }))
    if (frame.t === 'tool.call') {
      socket.send(JSON.stringify({
        t: 'tool.result',
        id: frame.id,
        ok: true,
        result: { text: 'Title: Self Test\nURL: https://example.com/\n\nInteractive elements: none' },
      }))
    }
  })

  const listed = await client.listTools()
  const result = await client.callTool({ name: 'browser_snapshot', arguments: {} })
  const text = result.content?.[0]?.type === 'text' ? result.content[0].text : ''
  const summary = {
    toolCount: listed.tools.length,
    gateway: helloOk.caps?.gateway ?? true,
    snapshotOk: !result.isError,
    snapshotStartsWith: text.slice(0, 40),
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  if (summary.toolCount !== 24 || summary.gateway !== false || !summary.snapshotOk) process.exitCode = 1
} finally {
  socket?.close()
  await client.close()
}
