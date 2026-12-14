#!/usr/bin/env node
/**
 * Start the compiled MCP server over stdio and verify its tool catalog.
 *
 * Uses port 0 so the self-check never collides with a running host. This is a
 * transport-level smoke test only: it does not connect a browser extension and
 * does not execute any page action.
 */

import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url))
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entry, '--port', '0'],
  stderr: 'inherit',
})
const client = new Client({ name: 'dsh-browser-mcp-selfcheck', version: '0.1.0' })

try {
  await client.connect(transport)
  const listed = await client.listTools()
  const names = listed.tools.map((tool) => tool.name)
  process.stdout.write(`${JSON.stringify({ toolCount: names.length, tools: names }, null, 2)}\n`)
  if (names.length !== 24) {
    process.stderr.write(`selfcheck failed: expected 24 tools, got ${names.length}\n`)
    process.exitCode = 1
  }
} finally {
  await client.close()
}
