#!/usr/bin/env node
/**
 * Read-only end-to-end check with a real browser extension.
 *
 * Spawns the compiled MCP server over stdio, waits for the extension to
 * reconnect, then calls browser_list_tabs and browser_snapshot. Only prints
 * short, redacted summaries; never dumps full page content.
 */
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

const client = new Client({ name: 'real-extension-verify', version: '0.0.0' })
await client.connect(transport)

const { tools } = await client.listTools()
console.log(`tools/list: ${tools.length}`)

const textOf = (result) =>
  (result.content ?? [])
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let tabsText = null
for (let attempt = 1; attempt <= 20; attempt += 1) {
  const result = await client.callTool({ name: 'browser_list_tabs', arguments: {} })
  if (result.isError !== true) {
    tabsText = textOf(result)
    break
  }
  console.log(`waiting for extension (${attempt}/20): ${textOf(result).slice(0, 120)}`)
  await sleep(1500)
}

if (tabsText === null) {
  console.error('FAILED: extension did not reconnect')
  await client.close()
  process.exit(1)
}

// Summarize tab list without dumping URLs.
const extractJson = (text) => {
  const start = text.indexOf('<UNTRUSTED_PAGE_CONTENT')
  if (start === -1) return null
  const bodyStart = text.indexOf('>', start) + 1
  const close = text.indexOf('</UNTRUSTED_PAGE_CONTENT', bodyStart)
  if (bodyStart <= 0 || close === -1) return null
  try {
    return JSON.parse(text.slice(bodyStart, close).trim())
  } catch {
    return null
  }
}

const parsedTabs = extractJson(tabsText)
const tabs = Array.isArray(parsedTabs) ? parsedTabs : (parsedTabs?.tabs ?? [])
console.log(
  `browser_list_tabs: count=${tabs.length}, active=${tabs.filter((t) => t.active).length}, ` +
    `http=${tabs.filter((t) => /^https?:/.test(t.url ?? '')).length}`,
)
if (tabs.length === 0) {
  console.log(`raw list_tabs length: ${tabsText.length}`)
  console.log(`raw list_tabs head: ${tabsText.slice(0, 400).replace(/\s+/g, ' ')}`)
}

const target =
  tabs.find((tab) => tab.active && /^https?:/.test(tab.url ?? '')) ??
  tabs.find((tab) => /^https?:/.test(tab.url ?? ''))
if (target !== undefined) {
  console.log(`browser_follow_tab: tabId=${target.tabId}, title=${String(target.title ?? '').slice(0, 60)}`)
  const followed = await client.callTool({ name: 'browser_follow_tab', arguments: { tabId: target.tabId } })
  console.log(`browser_follow_tab isError: ${followed.isError === true}`)
  if (followed.isError === true) console.log(`browser_follow_tab error: ${textOf(followed).slice(0, 160)}`)
} else {
  console.log('browser_follow_tab: skipped (no http/https tab found)')
}

const snapshot = await client.callTool({ name: 'browser_snapshot', arguments: {} })
const snapshotText = textOf(snapshot)
console.log(`browser_snapshot isError: ${snapshot.isError === true}`)
console.log(`browser_snapshot length: ${snapshotText.length}`)
console.log(`browser_snapshot head: ${snapshotText.slice(0, 160).replace(/\s+/g, ' ')}`)

await client.close()
console.log('OK: read-only MCP round-trip completed')
