import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, type RawData } from 'ws'
import { StandaloneBridgeServer } from '../src/bridge-server.js'
import type { Config } from '../src/config.js'
import { createMcpServer } from '../src/mcp-server.js'
import { TOOL_DEFINITIONS } from '../src/tools.js'

const CAPS = { textOnly: true as const, snapshotMaxChars: 32_000, maxInteractiveItems: 60 }

interface ToolCallFrame {
  t: 'tool.call'
  id: string
  name: string
  args: Record<string, unknown>
}

type Responder = (call: ToolCallFrame) => { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }

const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanupFns.splice(0).reverse()) {
    try {
      await cleanup()
    } catch {
      // Best effort.
    }
  }
})

async function startBridge(): Promise<{ server: StandaloneBridgeServer; url: string }> {
  const server = new StandaloneBridgeServer({
    port: 0,
    caps: CAPS,
    helloTimeoutMs: 1_000,
    pingIntervalMs: 60_000,
    toolTimeoutMs: 1_000,
  })
  const port = await server.listen()
  cleanupFns.push(() => server.close())
  return { server, url: `ws://127.0.0.1:${port}/ext/bridge` }
}

async function connectExtension(url: string, responder: Responder): Promise<WebSocket> {
  const socket = new WebSocket(url, { origin: 'chrome-extension://test-extension-id' })
  cleanupFns.push(() => { socket.close() })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => { resolve() })
    socket.once('error', reject)
  })
  socket.send(JSON.stringify({ t: 'hello', token: '', caps: CAPS }))
  await new Promise<void>((resolve, reject) => {
    socket.once('message', (data: RawData) => {
      const frame = JSON.parse(String(data)) as { t?: string }
      if (frame.t === 'hello.ok') resolve()
      else reject(new Error(`unexpected handshake frame: ${String(data)}`))
    })
  })
  socket.on('message', (data: RawData) => {
    const frame = JSON.parse(String(data)) as { t?: string }
    if (frame.t === 'ping') {
      socket.send(JSON.stringify({ t: 'pong' }))
      return
    }
    if (frame.t !== 'tool.call') return
    const call = frame as ToolCallFrame
    const answer = responder(call)
    socket.send(JSON.stringify(answer.ok
      ? { t: 'tool.result', id: call.id, ok: true, result: answer.result }
      : { t: 'tool.result', id: call.id, ok: false, error: answer.error }))
  })
  return socket
}

async function connectMcp(server: StandaloneBridgeServer, config: Config): Promise<Client> {
  const mcp = createMcpServer(server, config)
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
  cleanupFns.push(async () => { await client.close(); await mcp.close() })
  return client
}

function baseConfig(screenshotDir: string): Config {
  return {
    port: 0,
    screenshotDir,
    toolTimeoutMs: 1_000,
    snapshotMaxChars: 32_000,
    maxInteractiveItems: 60,
    helloTimeoutMs: 1_000,
    pingIntervalMs: 60_000,
  }
}

describe('MCP server', () => {
  it('lists all 24 tools', async () => {
    const { server } = await startBridge()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-browser-mcp-list-'))
    cleanupFns.push(() => rm(directory, { recursive: true, force: true }))
    const client = await connectMcp(server, baseConfig(directory))
    const listed = await client.listTools()
    expect(listed.tools).toHaveLength(24)
    expect(listed.tools.map((tool) => tool.name)).toEqual(TOOL_DEFINITIONS.map((tool) => tool.name))
    const click = listed.tools.find((tool) => tool.name === 'browser_click')
    expect(click?.inputSchema.required).toEqual(['index'])
    expect(click?.annotations?.destructiveHint).toBe(true)
  })

  it('round-trips a browser snapshot through a fake extension', async () => {
    const { server, url } = await startBridge()
    await connectExtension(url, () => ({ ok: true, result: { text: 'Title: Test\nURL: https://example.com' } }))
    const directory = await mkdtemp(join(tmpdir(), 'dsh-browser-mcp-call-'))
    cleanupFns.push(() => rm(directory, { recursive: true, force: true }))
    const client = await connectMcp(server, baseConfig(directory))

    const result = await client.callTool({ name: 'browser_snapshot', arguments: {} })
    expect(result.isError).not.toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: 'Title: Test\nURL: https://example.com' }])
  })

  it('maps extension failures to isError results', async () => {
    const { server, url } = await startBridge()
    await connectExtension(url, () => ({ ok: false, error: { code: 'action-failed', message: 'denied' } }))
    const directory = await mkdtemp(join(tmpdir(), 'dsh-browser-mcp-error-'))
    cleanupFns.push(() => rm(directory, { recursive: true, force: true }))
    const client = await connectMcp(server, baseConfig(directory))

    const result = await client.callTool({ name: 'browser_click', arguments: { index: 1 } })
    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: 'action-failed: denied' }])
  })

  it('writes screenshots and returns the path', async () => {
    const { server, url } = await startBridge()
    const payload = Buffer.from('fake-image').toString('base64')
    await connectExtension(url, () => ({ ok: true, result: { data: payload } }))
    const directory = await mkdtemp(join(tmpdir(), 'dsh-browser-mcp-shot-'))
    cleanupFns.push(() => rm(directory, { recursive: true, force: true }))
    const client = await connectMcp(server, baseConfig(directory))

    const result = await client.callTool({ name: 'browser_screenshot', arguments: { format: 'png' } })
    expect(result.isError).not.toBe(true)
    const first = result.content[0]
    expect(first).toMatchObject({ type: 'text' })
    const text = (first as { text: string }).text
    expect(text).toMatch(/^Screenshot saved: /)
    const file = text.slice('Screenshot saved: '.length)
    expect(await readFile(file, 'utf8')).toBe('fake-image')
  })

  it('rejects invalid upload paths before contacting the extension', async () => {
    const { server, url } = await startBridge()
    let calls = 0
    await connectExtension(url, () => {
      calls += 1
      return { ok: true, result: { text: 'should not run' } }
    })
    const directory = await mkdtemp(join(tmpdir(), 'dsh-browser-mcp-upload-'))
    cleanupFns.push(() => rm(directory, { recursive: true, force: true }))
    const client = await connectMcp(server, baseConfig(directory))

    const result = await client.callTool({
      name: 'browser_upload_file',
      arguments: { index: 0, files: ['relative.png'] },
    })
    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('bad-args:')
    expect(calls).toBe(0)
  })

  it('reports bridge-closed when no extension is connected', async () => {
    const { server } = await startBridge()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-browser-mcp-empty-'))
    cleanupFns.push(() => rm(directory, { recursive: true, force: true }))
    const client = await connectMcp(server, baseConfig(directory))

    const result = await client.callTool({ name: 'browser_snapshot', arguments: {} })
    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('bridge-closed:')
  })

  it('rejects unknown tool names without touching the bridge', async () => {
    const { server } = await startBridge()
    const directory = await mkdtemp(join(tmpdir(), 'dsh-browser-mcp-unknown-'))
    cleanupFns.push(() => rm(directory, { recursive: true, force: true }))
    const client = await connectMcp(server, baseConfig(directory))

    const result = await client.callTool({ name: 'browser_nope', arguments: {} })
    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toBe('bad-args: unknown browser tool: browser_nope')
  })
})
