#!/usr/bin/env node
/** Reload baidu, then capture real XHR/fetch responses. */
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/index.js'],
  cwd: root,
  stderr: 'inherit',
})
const client = new Client({ name: 'network-data', version: '0.0.0' })
await client.connect(transport)

const textOf = (r) => (r.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const call = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: args })
  const text = textOf(result)
  const ok = result.isError !== true
  console.log(`[${name}] ${ok ? 'OK' : 'ERROR'}${ok ? '' : `: ${text.slice(0, 180)}`}`)
  return { ok, text }
}
const parseTabs = (text) => {
  const start = text.indexOf('<UNTRUSTED_PAGE_CONTENT')
  const bodyStart = text.indexOf('>', start) + 1
  const close = text.indexOf('</UNTRUSTED_PAGE_CONTENT', bodyStart)
  if (start === -1 || close === -1) return null
  try {
    return JSON.parse(text.slice(bodyStart, close).trim()).tabs ?? null
  } catch {
    return null
  }
}

console.log(`tools/list: ${(await client.listTools()).tools.length}`)
for (let attempt = 1; attempt <= 30; attempt += 1) {
  const result = await client.callTool({ name: 'browser_list_tabs', arguments: {} })
  if (result.isError !== true) break
  if (attempt === 30) {
    console.error('FAILED: extension did not reconnect')
    await client.close()
    process.exit(1)
  }
  await sleep(1500)
}

const listed = await call('browser_list_tabs')
const tabs = parseTabs(listed.text) ?? []
const baidu = tabs.find((tab) => /baidu\.com/.test(tab.url ?? ''))
console.log(`baidu tab: ${baidu === undefined ? 'none' : baidu.tabId}`)
if (baidu !== undefined) {
  await call('browser_follow_tab', { tabId: baidu.tabId })
  const reloaded = await call('browser_reload')
  if (reloaded.ok) {
    const capture = await call('browser_network_capture', { durationMs: 5000, maxResponses: 10 })
    console.log(`capture length: ${capture.text.length}`)
    console.log(`capture head: ${capture.text.slice(0, 400).replace(/\s+/g, ' ')}`)
  }
}

await client.close()
console.log('DONE: network data verification finished')
