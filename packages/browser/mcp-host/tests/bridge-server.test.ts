import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, type RawData } from 'ws'
import {
  BridgeToolError,
  PortInUseError,
  StandaloneBridgeServer,
  type StandaloneBridgeServerOptions,
} from '../src/bridge-server.js'
import type { BridgeFrame } from '@yuxianglin/dsh-bridge-browser/protocol'

const CAPS = { textOnly: true as const, snapshotMaxChars: 32_000, maxInteractiveItems: 60 }

const servers: StandaloneBridgeServer[] = []
const sockets: WebSocket[] = []

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close()
  }
  for (const server of servers.splice(0)) await server.close()
})

async function startServer(overrides: Partial<StandaloneBridgeServerOptions> = {}): Promise<{
  server: StandaloneBridgeServer
  port: number
  url: string
}> {
  const server = new StandaloneBridgeServer({
    port: 0,
    caps: CAPS,
    helloTimeoutMs: 1_000,
    pingIntervalMs: 60_000,
    toolTimeoutMs: 1_000,
    ...overrides,
  })
  servers.push(server)
  const port = await server.listen()
  return { server, port, url: `ws://127.0.0.1:${port}/ext/bridge` }
}

function connect(url: string, origin: string): Promise<WebSocket> {
  const socket = new WebSocket(url, { origin })
  sockets.push(socket)
  return new Promise((resolve, reject) => {
    socket.once('open', () => { resolve(socket) })
    socket.once('error', reject)
  })
}

function nextFrame(socket: WebSocket, predicate: (frame: BridgeFrame) => boolean, timeoutMs = 2_000): Promise<BridgeFrame> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('timed out waiting for bridge frame'))
    }, timeoutMs)
    const onMessage = (data: RawData): void => {
      let frame: BridgeFrame | undefined
      try {
        frame = JSON.parse(String(data)) as BridgeFrame
      } catch {
        return
      }
      if (frame !== undefined && predicate(frame)) {
        cleanup()
        resolve(frame)
      }
    }
    const onClose = (code: number): void => {
      cleanup()
      reject(new Error(`socket closed while waiting for a frame: ${code}`))
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.off('message', onMessage)
      socket.off('close', onClose)
    }
    socket.on('message', onMessage)
    socket.on('close', onClose)
  })
}

function nextClose(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    socket.once('close', (code: number) => { resolve(code) })
  })
}

function hello(socket: WebSocket, token = ''): void {
  socket.send(JSON.stringify({
    t: 'hello',
    token,
    caps: CAPS,
  }))
}

async function handshake(socket: WebSocket, token = ''): Promise<void> {
  hello(socket, token)
  await nextFrame(socket, (frame) => frame.t === 'hello.ok')
}

describe('standalone bridge server', () => {
  it('serves the discovery endpoint', async () => {
    const { port, url } = await startServer()
    const response = await fetch(`http://127.0.0.1:${port}/ext/bridge-config`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ wsUrl: url })
  })

  it('accepts a loopback chrome-extension origin without a token', async () => {
    const { url, server } = await startServer()
    const socket = await connect(url, 'chrome-extension://test-extension-id')
    await handshake(socket)
    expect(server.hasConnection()).toBe(true)
  })

  it('rejects a non-extension origin without a token', async () => {
    const { url } = await startServer({ token: 'secret-token' })
    const socket = await connect(url, 'http://example.com')
    const closed = nextClose(socket)
    hello(socket)
    expect(await closed).toBe(4002)
  })

  it('accepts a non-extension origin with the configured token', async () => {
    const { url, server } = await startServer({ token: 'secret-token' })
    const socket = await connect(url, 'http://example.com')
    await handshake(socket, 'secret-token')
    expect(server.hasConnection()).toBe(true)
  })

  it('rejects a bad token', async () => {
    const { url } = await startServer({ token: 'secret-token' })
    const socket = await connect(url, 'http://example.com')
    const closed = nextClose(socket)
    hello(socket, 'wrong-token')
    expect(await closed).toBe(4002)
  })

  it('dispatches a tool call and resolves its result', async () => {
    const { url } = await startServer()
    const socket = await connect(url, 'chrome-extension://test-extension-id')
    await handshake(socket)
    const callFrame = nextFrame(socket, (frame) => frame.t === 'tool.call')
    const server = servers[0]!
    const resultPromise = server.requestTool('browser_snapshot', {}, new AbortController().signal, 1_000)
    const call = await callFrame
    expect(call.t).toBe('tool.call')
    if (call.t !== 'tool.call') throw new Error('unreachable')
    socket.send(JSON.stringify({
      t: 'tool.result',
      id: call.id,
      ok: true,
      result: { text: 'Title: Test' },
    }))
    await expect(resultPromise).resolves.toEqual({ text: 'Title: Test' })
  })

  it('maps an extension failure to BridgeToolError', async () => {
    const { url } = await startServer()
    const socket = await connect(url, 'chrome-extension://test-extension-id')
    await handshake(socket)
    const callFrame = nextFrame(socket, (frame) => frame.t === 'tool.call')
    const server = servers[0]!
    const resultPromise = server.requestTool('browser_click', { index: 1 }, new AbortController().signal, 1_000)
    const call = await callFrame
    if (call.t !== 'tool.call') throw new Error('unreachable')
    socket.send(JSON.stringify({
      t: 'tool.result',
      id: call.id,
      ok: false,
      error: { code: 'action-failed', message: 'denied' },
    }))
    await expect(resultPromise).rejects.toMatchObject({ code: 'action-failed', message: 'denied' })
  })

  it('times out and sends tool.cancel', async () => {
    const { url } = await startServer({ toolTimeoutMs: 50 })
    const socket = await connect(url, 'chrome-extension://test-extension-id')
    await handshake(socket)
    const callFrame = nextFrame(socket, (frame) => frame.t === 'tool.call')
    const cancelFrame = nextFrame(socket, (frame) => frame.t === 'tool.cancel')
    const server = servers[0]!
    const resultPromise = server.requestTool('browser_wait', {}, new AbortController().signal, 50)
    const call = await callFrame
    await expect(resultPromise).rejects.toMatchObject({ code: 'timeout' })
    const cancel = await cancelFrame
    if (call.t !== 'tool.call' || cancel.t !== 'tool.cancel') throw new Error('unreachable')
    expect(cancel.id).toBe(call.id)
  })

  it('answers extension rpc frames with host-unavailable', async () => {
    const { url } = await startServer()
    const socket = await connect(url, 'chrome-extension://test-extension-id')
    await handshake(socket)
    const reply = nextFrame(socket, (frame) => frame.t === 'rpc.result')
    socket.send(JSON.stringify({ t: 'rpc', id: 'r1', method: 'session.list', payload: {} }))
    const frame = await reply
    expect(frame).toMatchObject({
      t: 'rpc.result',
      id: 'r1',
      ok: false,
      error: { code: 'host-unavailable' },
    })
  })

  it('answers extension respond frames with host-unavailable', async () => {
    const { url } = await startServer()
    const socket = await connect(url, 'chrome-extension://test-extension-id')
    await handshake(socket)
    const reply = nextFrame(socket, (frame) => frame.t === 'respond.result')
    socket.send(JSON.stringify({
      t: 'respond',
      id: 's1',
      rpcId: 'e1',
      result: { ok: true },
    }))
    const frame = await reply
    expect(frame).toMatchObject({
      t: 'respond.result',
      id: 's1',
      ok: false,
      error: { code: 'host-unavailable' },
    })
  })

  it('replaces the previous connection and settles its pending calls', async () => {
    const { url } = await startServer({ toolTimeoutMs: 5_000 })
    const first = await connect(url, 'chrome-extension://test-extension-id')
    await handshake(first)
    const callFrame = nextFrame(first, (frame) => frame.t === 'tool.call')
    const server = servers[0]!
    const pending = server.requestTool('browser_wait', {}, new AbortController().signal, 5_000)
    const pendingRejected = expect(pending).rejects.toBeInstanceOf(BridgeToolError)
    await callFrame
    const firstClosed = nextClose(first)
    const second = await connect(url, 'chrome-extension://test-extension-id')
    await handshake(second)
    expect(await firstClosed).toBe(4000)
    await pendingRejected
    expect(server.hasConnection()).toBe(true)
  })

  it('refuses to bind an occupied port', async () => {
    const { port } = await startServer()
    const second = new StandaloneBridgeServer({
      port,
      caps: CAPS,
      helloTimeoutMs: 1_000,
      pingIntervalMs: 60_000,
      toolTimeoutMs: 1_000,
    })
    await expect(second.listen()).rejects.toBeInstanceOf(PortInUseError)
    await second.close()
  })
})
