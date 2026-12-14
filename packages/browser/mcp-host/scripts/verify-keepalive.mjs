#!/usr/bin/env node
/**
 * MV3 keepalive check: hold one MCP server + extension connection for a fixed
 * window and poll a read-only tool once per minute. Reports every failure with
 * its elapsed time so short service-worker reconnect gaps are visible.
 *
 * Usage: node scripts/verify-keepalive.mjs [durationSeconds]
 */
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const durationSeconds = Number(process.argv[2] ?? 900)
const pollMs = 60_000
const started = Date.now()

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/index.js'],
  cwd: root,
  stderr: 'inherit',
})
const client = new Client({ name: 'keepalive-verify', version: '0.0.0' })
await client.connect(transport)

const textOf = (result) =>
  (result.content ?? [])
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const elapsed = () => Math.round((Date.now() - started) / 1000)

let ok = 0
let failed = 0
let consecutiveFailures = 0
const failures = []

while ((Date.now() - started) / 1000 < durationSeconds) {
  const result = await client.callTool({ name: 'browser_list_tabs', arguments: {} })
  if (result.isError !== true) {
    ok += 1
    consecutiveFailures = 0
    console.log(`[${elapsed()}s] ok`)
  } else {
    failed += 1
    consecutiveFailures += 1
    const message = textOf(result).slice(0, 160).replace(/\s+/g, ' ')
    failures.push(`[${elapsed()}s] ${message}`)
    console.log(`[${elapsed()}s] FAIL (${consecutiveFailures} in a row): ${message}`)
  }
  await sleep(pollMs)
}

await client.close()
console.log(`KEEPALIVE SUMMARY: duration=${elapsed()}s ok=${ok} failed=${failed}`)
if (failures.length > 0) console.log(`failures:\n${failures.join('\n')}`)
console.log('DONE: keepalive verification finished')
