/**
 * MCP stdio server exposing the dsh-browser extension's 24 browser tools.
 *
 * The MCP client is Claude Code. Tool calls are forwarded verbatim as
 * `tool.call` frames to the extension; page text stays inside the extension's
 * existing `UNTRUSTED_PAGE_CONTENT` boundary.
 */

import { randomUUID } from 'node:crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import { BridgeToolError, StandaloneBridgeServer } from './bridge-server.js'
import type { Config } from './config.js'
import {
  TOOL_DEFINITIONS,
  TOOL_NAMES,
  ToolArgumentError,
  mapToolResult,
  prepareToolArgs,
} from './tools.js'

/** Build the MCP server bound to one bridge server. */
export function createMcpServer(bridge: StandaloneBridgeServer, config: Config): Server {
  const sessionId = randomUUID()
  const server = new Server(
    { name: 'agent-browser-mcp', version: '0.1.25-dev.1' },
    { capabilities: { tools: {} } },
  )

  server.onclose = () => bridge.releaseSession(sessionId)
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...TOOL_DEFINITIONS],
  }))

  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const name = request.params.name
    const args = isRecord(request.params.arguments) ? request.params.arguments : {}
    if (!TOOL_NAMES.has(name)) {
      return errorResult('bad-args', `unknown browser tool: ${name}`)
    }
    try {
      const prepared = await prepareToolArgs(name, args)
      const result = await bridge.requestTool(name, prepared, extra.signal, config.toolTimeoutMs, sessionId)
      const text = await mapToolResult(name, result, config.screenshotDir, prepared)
      return { content: [{ type: 'text', text }] }
    } catch (error: unknown) {
      if (error instanceof BridgeToolError) return errorResult(error.code, error.message)
      if (error instanceof ToolArgumentError) return errorResult(error.code, error.message)
      return errorResult('internal', error instanceof Error ? error.message : String(error))
    }
  })

  return server
}

function errorResult(code: string, message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: `${code}: ${message}` }],
    isError: true,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
