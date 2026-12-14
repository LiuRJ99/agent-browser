/**
 * Standalone bridge server for the dsh-browser extension.
 *
 * This is the server half of the wire contract imported from dsh-browser's
 * `protocol.ts`. The extension dials in; this process answers `hello`, sends
 * `tool.call` frames, and waits for `tool.result`. No DSH host is involved.
 *
 * The route lives outside any DSH `/api` trust fence, so it carries its own
 * authentication: a loopback socket whose Origin is `chrome-extension://...`
 * is accepted without a token (Chrome extensions cannot forge that header);
 * Firefox's `moz-extension://` origins are per-install UUIDs, so they must
 * present the configured bearer token.
 */

import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import {
  BRIDGE_CONFIG_PATH,
  BRIDGE_PATH,
  parseBridgeFrame,
  type BridgeCaps,
  type BridgeFrame,
  type ToolErrorCode,
} from '@yuxianglin/dsh-bridge-browser/protocol'

/** One in-flight tool call awaiting the extension's `tool.result`. */
interface PendingTool {
  resolve: (result: unknown) => void
  reject: (error: BridgeToolError) => void
  timer: NodeJS.Timeout | undefined
}

/** A socket that passed authentication and owns the single active slot. */
interface ReadyConnection {
  ws: WebSocket
  ping: NodeJS.Timeout
}

/** Options for {@link StandaloneBridgeServer}. */
export interface StandaloneBridgeServerOptions {
  /** Loopback port; 0 binds an ephemeral port (tests only). */
  port: number
  /** Optional bearer token. */
  token?: string
  /** Capabilities echoed in `hello.ok`. */
  caps: BridgeCaps
  /** Seconds a fresh socket may take to present `hello`. */
  helloTimeoutMs: number
  /** Server ping cadence in ms. */
  pingIntervalMs: number
  /** Default per-tool-call timeout in ms. */
  toolTimeoutMs: number
}

/** Error thrown by requestTool; MCP handlers turn it into an isError result. */
export class BridgeToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'BridgeToolError'
  }
}

/** The requested loopback port is already in use. */
export class PortInUseError extends Error {
  constructor(readonly port: number) {
    super(
      `Port ${port} is already in use. Another agent-browser-mcp instance (or another process) owns it. `
      + 'Stop that process or start this one with --port <n>; the extension bridge URL must match.',
    )
    this.name = 'PortInUseError'
  }
}

/** Loopback IPv4/IPv6 literals (IPv4-mapped included). */
export function isLoopbackAddress(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * Constant-time token comparison. Length mismatch fails fast; a wrong-length
 * token can never verify.
 * @param expected - configured token.
 * @param actual - token presented by the client.
 * @returns true only when both are byte-equal.
 */
export function verifyToken(expected: string, actual: string): boolean {
  const expectedBuffer = Buffer.from(expected, 'utf8')
  const actualBuffer = Buffer.from(actual, 'utf8')
  if (expectedBuffer.length === 0 || expectedBuffer.length !== actualBuffer.length) return false
  return timingSafeEqual(expectedBuffer, actualBuffer)
}

function sendFrame(ws: WebSocket, frame: BridgeFrame): void {
  if (ws.readyState !== WebSocket.OPEN) return
  ws.send(JSON.stringify(frame))
}

/**
 * Decode one ws message payload to text.
 * @param data - ws message payload.
 * @returns the decoded UTF-8 text.
 */
export function messageToText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

/**
 * Token-authenticated bridge server with a single extension slot.
 * Construct once per MCP server process; dispose with {@link close}.
 */
export class StandaloneBridgeServer {
  private readonly wss = new WebSocketServer({ noServer: true })
  private readonly http: Server
  private current: ReadyConnection | null = null
  private readonly pendingTools = new Map<string, PendingTool>()
  private closed = false
  private listeningPort: number | undefined

  constructor(private readonly options: StandaloneBridgeServerOptions) {
    this.http = createServer((request, response) => { this.handleHttp(request, response) })
    this.http.on('upgrade', (request, socket, head) => { this.handleUpgrade(request, socket, head) })
  }

  /**
   * Bind the loopback HTTP/WS listener.
   * @returns the actual bound port (useful when options.port is 0).
   * @throws PortInUseError when the port is occupied.
   */
  async listen(): Promise<number> {
    if (this.listeningPort !== undefined) return this.listeningPort
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        this.http.off('listening', onListening)
        reject(error.code === 'EADDRINUSE' ? new PortInUseError(this.options.port) : error)
      }
      const onListening = (): void => {
        this.http.off('error', onError)
        resolve()
      }
      this.http.once('error', onError)
      this.http.once('listening', onListening)
      this.http.listen(this.options.port, '127.0.0.1')
    })
    const address = this.http.address()
    if (address === null || typeof address === 'string') throw new Error('bridge server did not bind a TCP port')
    this.listeningPort = (address as AddressInfo).port
    return this.listeningPort
  }

  /** @returns the bound port, or undefined before listen(). */
  port(): number | undefined {
    return this.listeningPort
  }

  /** @returns whether an authenticated extension is currently connected. */
  hasConnection(): boolean {
    return this.current !== null
  }

  /**
   * Request one browser action from the connected extension.
   * @param name - tool name (also the wire action name).
   * @param args - validated tool arguments.
   * @param signal - caller cancellation (abort settles the call as cancelled).
   * @param timeoutMs - per-call budget; defaults to the server option.
   * @returns the extension's action result.
   * @throws BridgeToolError when no extension is connected, the call times
   *   out, is cancelled, or the extension reports a failure.
   */
  requestTool(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    timeoutMs: number = this.options.toolTimeoutMs,
    sessionId?: string,
  ): Promise<unknown> {
    const connection = this.current
    if (connection === null) {
      throw new BridgeToolError('bridge-closed', 'no browser extension is connected to the standalone MCP host')
    }
    if (signal.aborted) {
      throw new BridgeToolError('bridge-closed', 'tool call cancelled before dispatch')
    }
    const id = randomUUID()
    const expiresAt = Date.now() + timeoutMs
    return new Promise<unknown>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const settle = (error: BridgeToolError | undefined, result?: unknown): void => {
        if (timer !== undefined) clearTimeout(timer)
        this.pendingTools.delete(id)
        signal.removeEventListener('abort', onAbort)
        if (error === undefined) resolve(result)
        else reject(error)
      }
      const cancel = (error: BridgeToolError): void => {
        // Withdraw a pending approval before settling locally so a late click
        // cannot execute an expired action.
        sendFrame(connection.ws, { t: 'tool.cancel', id })
        settle(error)
      }
      const onAbort = (): void => {
        cancel(new BridgeToolError('bridge-closed', 'tool call cancelled before the extension answered'))
      }
      timer = setTimeout(() => {
        cancel(new BridgeToolError('timeout', `browser action "${name}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      signal.addEventListener('abort', onAbort, { once: true })
      this.pendingTools.set(id, { resolve: result => settle(undefined, result), reject: error => settle(error), timer })
      connection.ws.send(JSON.stringify({
        t: 'tool.call',
        id,
        name,
        args,
        expiresAt,
        ...(sessionId ? { sessionId } : {}),
      } satisfies BridgeFrame), (error) => {
        if (error !== undefined && error !== null) {
          settle(new BridgeToolError('bridge-closed', `bridge socket failed before delivery: ${error.message}`))
        }
      })
    })
  }

  releaseSession(sessionId: string): void {
    if (this.current) sendFrame(this.current.ws, {
      t: 'event',
      frame: { rpcId: randomUUID(), method: 'mcp.session.closed', payload: { sessionId } },
    })
  }

  /** Terminate the server: close the acceptor, drop sockets, settle pending calls. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.replaceConnection(1001, 'server closing')
    for (const socket of this.wss.clients) socket.terminate()
    await new Promise<void>((resolve) => { this.wss.close(() => { resolve() }) })
    this.http.closeAllConnections?.()
    await new Promise<void>((resolve) => { this.http.close(() => { resolve() }) })
  }

  private handleHttp(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== BRIDGE_CONFIG_PATH) {
      json(response, 404, { error: 'not-found' })
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      json(response, 405, { error: 'method-not-allowed' }, { allow: 'GET, HEAD' })
      return
    }
    const port = this.listeningPort
    if (port === undefined) {
      json(response, 503, { error: 'not-listening' })
      return
    }
    const body = JSON.stringify({ wsUrl: `ws://127.0.0.1:${port}${BRIDGE_PATH}` })
    response.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(body)),
    })
    response.end(request.method === 'HEAD' ? undefined : body)
  }

  private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== BRIDGE_PATH) {
      socket.destroy()
      return
    }
    const remoteAddress = request.socket.remoteAddress
    const origin = request.headers.origin
    try {
      this.wss.handleUpgrade(request, socket, head, (ws) => { this.attach(ws, remoteAddress, origin) })
    } catch {
      socket.destroy()
    }
  }

  private attach(ws: WebSocket, remoteAddress: string | undefined, origin: string | undefined): void {
    let helloTimer: NodeJS.Timeout | undefined = setTimeout(() => {
      ws.close(4001, 'hello timeout')
    }, this.options.helloTimeoutMs)
    let ready = false

    const onMessage = (data: RawData): void => {
      const text = messageToText(data)
      const frame = parseBridgeFrame(text)
      if (frame === undefined) {
        ws.close(1008, 'unparseable frame')
        return
      }
      if (!ready) {
        if (frame.t !== 'hello') {
          ws.close(1008, 'hello first')
          return
        }
        if (!this.authenticate(remoteAddress, origin, frame.token)) {
          ws.close(4002, 'bad token')
          return
        }
        if (helloTimer !== undefined) clearTimeout(helloTimer)
        helloTimer = undefined
        ready = true
        this.promote(ws)
        return
      }
      this.handleReadyFrame(ws, frame)
    }
    const onGone = (): void => {
      if (helloTimer !== undefined) clearTimeout(helloTimer)
      if (this.current !== null && this.current.ws === ws) this.replaceConnection()
    }
    ws.on('message', onMessage)
    ws.once('close', onGone)
    ws.once('error', onGone)
  }

  private authenticate(remoteAddress: string | undefined, origin: string | undefined, token: string): boolean {
    // Loopback + a chrome-extension:// Origin is the zero-config Chrome path.
    // The Origin header is set by the browser and cannot be forged by a page.
    const loopbackNoToken = isLoopbackAddress(remoteAddress)
      && typeof origin === 'string'
      && origin.startsWith('chrome-extension://')
    if (loopbackNoToken) return true
    return this.options.token !== undefined && verifyToken(this.options.token, token)
  }

  /** Promote an authenticated socket to the single active slot. */
  private promote(ws: WebSocket): void {
    this.replaceConnection()
    const ping = setInterval(() => { sendFrame(ws, { t: 'ping' }) }, this.options.pingIntervalMs)
    this.current = { ws, ping }
    sendFrame(ws, { t: 'hello.ok', caps: this.options.caps })
    ws.once('close', () => { clearInterval(ping) })
  }

  private handleReadyFrame(ws: WebSocket, frame: BridgeFrame): void {
    switch (frame.t) {
      case 'tool.result':
        this.settleTool(frame.id, frame.ok, frame.ok ? frame.result : frame.error)
        break
      case 'rpc':
        sendFrame(ws, {
          t: 'rpc.result',
          id: frame.id,
          ok: false,
          error: {
            code: 'host-unavailable',
            message: 'This standalone MCP host does not provide DSH gateway RPCs. Browser tools are available through MCP.',
          },
        })
        break
      case 'respond':
        sendFrame(ws, {
          t: 'respond.result',
          id: frame.id,
          ok: false,
          error: {
            code: 'host-unavailable',
            message: 'This standalone MCP host does not provide DSH forwarded events.',
          },
        })
        break
      case 'pong':
      case 'hello':
      case 'hello.ok':
      case 'rpc.result':
      case 'respond.result':
      case 'event':
      case 'tool.call':
      case 'tool.cancel':
      case 'ping':
      case 'error':
        // Protocol violations and unsolicited server-side shapes are ignored;
        // the extension is the only sender on this channel.
        break
    }
  }

  private settleTool(id: string, ok: boolean, payload: unknown): void {
    const pending = this.pendingTools.get(id)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    this.pendingTools.delete(id)
    if (ok) pending.resolve(payload)
    else pending.reject(new BridgeToolError(payloadCode(payload), payloadMessage(payload)))
  }

  /** Close the current connection (if any) and settle its in-flight calls. */
  private replaceConnection(code = 4000, reason = 'replaced'): void {
    const connection = this.current
    if (connection === null) return
    this.current = null
    clearInterval(connection.ping)
    if (connection.ws.readyState === WebSocket.OPEN || connection.ws.readyState === WebSocket.CONNECTING) {
      connection.ws.close(code, reason)
    }
    for (const [id, pending] of this.pendingTools) {
      clearTimeout(pending.timer)
      this.pendingTools.delete(id)
      pending.reject(new BridgeToolError('bridge-closed', 'the extension connection was replaced'))
    }
  }
}

/**
 * Tool error payload → stable code.
 * @param payload - extension-reported error payload.
 * @returns the stable error code.
 */
export function payloadCode(payload: unknown): ToolErrorCode {
  if (typeof payload === 'object' && payload !== null) {
    const code = (payload as { code?: unknown }).code
    if (typeof code === 'string') return code as ToolErrorCode
    return 'internal'
  }
  return 'internal'
}

/**
 * Tool error payload → message.
 * @param payload - extension-reported error payload.
 * @returns the human-readable message.
 */
export function payloadMessage(payload: unknown): string {
  if (typeof payload === 'object' && payload !== null) {
    const message = (payload as { message?: unknown }).message
    if (typeof message === 'string' && message.length > 0) return message
    return 'browser action failed'
  }
  return 'browser action failed'
}

function json(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(text)),
    ...headers,
  })
  response.end(text)
}
