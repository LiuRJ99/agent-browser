/** A local stdio adapter per Claude client, one loopback listener per port.
 * The private socket carries MCP bytes, never an unauthenticated TCP API.
 */
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, unlink } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { StandaloneBridgeServer } from './bridge-server.js'
import type { Config } from './config.js'
import { createMcpServer } from './mcp-server.js'

async function endpoint(config: Config): Promise<string> {
  const uid = process.getuid!()
  const dir = join('/tmp', 'agent-browser-mcp-' + uid)
  await mkdir(dir, { mode: 0o700, recursive: true })
  const stat = await lstat(dir)
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error('Expected a private, user-owned MCP socket directory')
  }
  // Never silently inherit different authentication or file-output settings.
  const id = createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 32)
  return join(dir, config.port + '-' + id + '.sock')
}

function connect(path: string): Promise<Socket | undefined> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    socket.once('connect', () => resolve(socket))
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve(undefined)
      else reject(error)
    })
  })
}

export async function runAdapter(config: Config): Promise<void> {
  const path = await endpoint(config)
  let socket = await connect(path)
  if (!socket) {
    // Concurrent starters arbitrate via the exclusive TCP bind. Only the
    // winner publishes a socket; losing children exit without touching it.
    const child = fork(new URL('./index.js', import.meta.url), ['--shared-child'], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [],
    })
    child.on('error', () => { /* the connection deadline reports startup failure */ })
    child.send(config, () => { if (child.connected) child.disconnect() })
    child.unref()
    for (let attempt = 0; !socket && attempt < 60; attempt++) {
      await sleep(50)
      socket = await connect(path)
    }
    if (!socket) throw new Error('MCP bridge unavailable on port ' + config.port + ' (port in use or incompatible settings)')
  }
  const client = socket
  const finish = (): void => { client.destroy(); process.stdin.pause() }
  process.stdin.once('end', finish)
  process.stdin.once('close', finish)
  process.stdin.once('error', finish)
  process.stdout.once('error', finish)
  client.once('close', () => {
    process.stdin.unpipe(client)
    process.stdin.pause()
    if (!process.stdin.readableEnded) process.exitCode = 1
  })
  process.stdin.pipe(client)
  client.pipe(process.stdout, { end: false })
}

/** Called only after this process has acquired the requested TCP port. */
export async function serveClients(bridge: StandaloneBridgeServer, config: Config): Promise<void> {
  const path = await endpoint(config)
  const clients = new Set<Socket>()
  let idle: NodeJS.Timeout
  let closing = false
  const stop = (): void => {
    if (closing) return
    closing = true
    clearTimeout(idle)
    listener.close()
    for (const socket of clients) socket.destroy()
    void bridge.close()
  }
  const listener = createServer(socket => {
    clearTimeout(idle)
    clients.add(socket)
    const mcp = createMcpServer(bridge, config)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      void mcp.close()
      clients.delete(socket)
      if (!closing && clients.size === 0) idle = setTimeout(stop, 500)
    })
    void mcp.connect(new StdioServerTransport(socket, socket)).catch(() => socket.destroy())
  })
  // A previous hard kill can leave a stale Unix socket. Never unlink files
  // or another running owner's endpoint.
  const old = await lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err
    return undefined
  })
  if (old?.isSocket()) await unlink(path)
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(path, resolve)
  })
  idle = setTimeout(stop, 5000)
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}
