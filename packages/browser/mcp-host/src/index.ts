#!/usr/bin/env node
/**
 * Standalone agent-browser MCP host entry point.
 *
 * Starts the loopback bridge WebSocket server, then connects the MCP stdio
 * server that Claude Code launches. All diagnostic logging goes to stderr so
 * it never corrupts the MCP JSON-RPC stream on stdout.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { BridgeToolError, StandaloneBridgeServer } from './bridge-server.js'
import { runAdapter, serveClients } from './shared-host.js'
import { ConfigError, parseConfig, usage, type Config } from './config.js'
import { createMcpServer } from './mcp-server.js'
import { TOOL_DEFINITIONS } from './tools.js'

function log(message: string): void {
  process.stderr.write(`[agent-browser-mcp] ${message}\n`)
}

async function main(): Promise<void> {
  if (process.argv[2] === '--shared-child' && process.send) {
    const config = await new Promise<Config>(resolve => process.once('message', resolve))
    return start(config, true)
  }
  let parsed: ReturnType<typeof parseConfig>
  try {
    parsed = parseConfig(process.argv.slice(2))
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      log(`configuration error: ${error.message}`)
      process.stderr.write(`${usage()}\n`)
      process.exit(2)
    }
    throw error
  }
  if (parsed.help) {
    process.stderr.write(`${usage()}\n`)
    return
  }
  const config = parsed.config
  if (config.port !== 0 && process.getuid) return runAdapter(config)
  return start(config, false)
}

async function start(config: Config, shared: boolean): Promise<void> {

  const bridge = new StandaloneBridgeServer({
    port: config.port,
    ...(config.token === undefined ? {} : { token: config.token }),
    caps: {
      textOnly: true,
      snapshotMaxChars: config.snapshotMaxChars,
      maxInteractiveItems: config.maxInteractiveItems,
      // No DSH Gateway/session RPCs: the panel stays in approval/settings mode.
      gateway: false,
    },
    helloTimeoutMs: config.helloTimeoutMs,
    pingIntervalMs: config.pingIntervalMs,
    toolTimeoutMs: config.toolTimeoutMs,
  })

  let port: number
  try {
    port = await bridge.listen()
  } catch (error: unknown) {
    if (error instanceof Error) log(`bridge server failed: ${error.message}`)
    else log(`bridge server failed: ${String(error)}`)
    process.exit(1)
  }

  if (shared) return serveClients(bridge, config)
  const mcp = createMcpServer(bridge, config)
  log(`listening on ws://127.0.0.1:${port}/ext/bridge`)
  log(`discovery endpoint: http://127.0.0.1:${port}/ext/bridge-config`)
  log(`tools: ${TOOL_DEFINITIONS.length}`)
  log(`authentication: ${config.token === undefined ? 'loopback chrome-extension origin only' : 'loopback chrome-extension origin, or bearer token'}`)
  log(`tool timeout: ${config.toolTimeoutMs}ms`)

  let closing = false
  const shutdown = async (reason: string): Promise<void> => {
    if (closing) return
    closing = true
    log(`shutting down (${reason})`)
    try {
      await mcp.close()
    } catch {
      // The client may already have closed the transport.
    }
    try {
      await bridge.close()
    } catch {
      // Best effort during shutdown.
    }
    process.exit(0)
  }
  const release = mcp.onclose
  mcp.onclose = () => { release?.(); void shutdown('MCP transport closed') }
  process.stdin.once('end', () => { void shutdown('stdin ended') })
  process.stdin.once('close', () => { void shutdown('stdin closed') })
  process.stdin.once('error', () => { void shutdown('stdin error') })
  await mcp.connect(new StdioServerTransport())
  process.on('SIGINT', () => { void shutdown('SIGINT') })
  process.on('SIGTERM', () => { void shutdown('SIGTERM') })
  // Never log tool args or page content; this handler only reports the class
  // of failure so a broken tool call cannot take the whole host down silently.
  process.on('unhandledRejection', (reason: unknown) => {
    const message = reason instanceof BridgeToolError
      ? `${reason.code}: ${reason.message}`
      : reason instanceof Error ? reason.message : String(reason)
    log(`unhandled rejection: ${message}`)
  })
}

await main().catch(error => {
  log(error instanceof Error ? error.message : 'failed to start')
  process.exit(1)
})
