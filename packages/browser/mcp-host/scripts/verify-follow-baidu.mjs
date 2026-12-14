#!/usr/bin/env node
/** Follow an existing baidu tab to clear the tab-handoff pause. */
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
const client = new Client({ name: 'follow-baidu', version: '0.0.0' })
await client.connect(transport)

const textOf = (r) => (r.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

for (let i = 1; i <= 20; i += 1) {
  const r = await client.callTool({ name: 'browser_list_tabs', arguments: {} })
  if (r.isError !== true) break
  if (i === 20) {
    console.error('FAILED: extension did not reconnect')
    await client.close()
    process.exit(1)
  }
  await sleep(1500)
}

const listed = await client.callTool({ name: 'browser_list_tabs', arguments: {} })
const listText = textOf(listed)
console.log(`list_tabs isError: ${listed.isError === true}`)
if (listed.isError === true) {
  console.log(`list_tabs error: ${listText.slice(0, 200)}`)
  await client.close()
  process.exit(1)
}

const start = listText.indexOf('<UNTRUSTED_PAGE_CONTENT')
const bodyStart = listText.indexOf('>', start) + 1
const close = listText.indexOf('</UNTRUSTED_PAGE_CONTENT', bodyStart)
let tabs = []
try {
  tabs = JSON.parse(listText.slice(bodyStart, close).trim()).tabs ?? []
} catch {
  console.log(`raw list_tabs head: ${listText.slice(0, 300).replace(/\s+/g, ' ')}`)
}

const baidu = tabs.find((tab) => /baidu\.com/.test(tab.url ?? ''))
const target =
  baidu ??
  tabs.find((tab) => tab.active === true && /^https?:/.test(tab.url ?? '')) ??
  tabs.find((tab) => /^https?:/.test(tab.url ?? ''))
console.log(
  `tabs: ${tabs.length}, baidu: ${baidu === undefined ? 'none' : baidu.tabId}, ` +
    `following: ${target === undefined ? 'none' : target.tabId}`,
)
if (target === undefined) {
  await client.close()
  process.exit(2)
}

const followed = await client.callTool({ name: 'browser_follow_tab', arguments: { tabId: target.tabId } })
console.log(`follow_tab isError: ${followed.isError === true}`)
if (followed.isError === true) console.log(`follow_tab error: ${textOf(followed).slice(0, 200)}`)

const snap = await client.callTool({ name: 'browser_snapshot', arguments: {} })
console.log(`snapshot isError: ${snap.isError === true}`)
console.log(`snapshot head: ${textOf(snap).slice(0, 200).replace(/\s+/g, ' ')}`)

await client.close()
