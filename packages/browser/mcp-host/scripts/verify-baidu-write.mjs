#!/usr/bin/env node
/**
 * Real write-path check on baidu.com.
 *
 * Opens a background tab, follows it explicitly (avoids the tab-handoff pause),
 * types a query, presses Enter, and verifies the result page. Write actions
 * trigger the extension's origin approval; approve them in the side panel.
 *
 * Only prints short summaries, never full page content.
 */
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const QUERY = 'dsh-browser 测试'

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/index.js'],
  cwd: root,
  stderr: 'inherit',
})
const client = new Client({ name: 'baidu-write-verify', version: '0.0.0' })
await client.connect(transport)

const textOf = (result) =>
  (result.content ?? [])
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n')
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

const parseFieldIndex = (text) => {
  const formBlock = text.split('Form fields:')[1]
  if (formBlock !== undefined) {
    const match = formBlock.match(/^\s*\[(\d+)\]/m)
    if (match !== null) return Number(match[1])
  }
  const interactive = text.split('Interactive elements:')[1] ?? text
  const line = interactive.split('\n').find((entry) => /textbox|searchbox|combobox/.test(entry))
  const match = line?.match(/\[(\d+)\]/)
  return match === null || match === undefined ? null : Number(match[1])
}

const { tools } = await client.listTools()
console.log(`tools/list: ${tools.length}`)

// Wait for the auto-connecting extension.
for (let attempt = 1; attempt <= 20; attempt += 1) {
  const result = await client.callTool({ name: 'browser_list_tabs', arguments: {} })
  if (result.isError !== true) break
  if (attempt === 20) {
    console.error('FAILED: extension did not reconnect')
    await client.close()
    process.exit(1)
  }
  await sleep(1500)
}

// 1. Open baidu in the background so the user's foreground tab is not changed.
const opened = await call('browser_open_tab', { url: 'https://www.baidu.com/', active: false })
if (!opened.ok) {
  await client.close()
  process.exit(1)
}
await call('browser_wait', { ms: 1500 })

// 2. Explicitly follow the baidu tab.
const listed = await call('browser_list_tabs')
const tabs = parseTabs(listed.text) ?? []
const baidu = tabs.find((tab) => /baidu\.com/.test(tab.url ?? ''))
console.log(`baidu tab: ${baidu === undefined ? 'none' : baidu.tabId}`)
if (baidu === undefined) {
  await client.close()
  process.exit(1)
}
const followed = await call('browser_follow_tab', { tabId: baidu.tabId })
if (!followed.ok) {
  await client.close()
  process.exit(1)
}
await call('browser_wait', { ms: 500 })

// 3. Locate the search field.
const snap = await call('browser_snapshot')
if (!snap.ok) {
  await client.close()
  process.exit(1)
}
const fieldIndex = parseFieldIndex(snap.text)
console.log(`search field index: ${fieldIndex}`)
if (fieldIndex === null) {
  console.log(`snapshot head: ${snap.text.slice(0, 600).replace(/\s+/g, ' ')}`)
  await client.close()
  process.exit(1)
}

// 4. Type the query and submit.
const typed = await call('browser_type', { index: fieldIndex, text: QUERY, replace: true })
if (!typed.ok) {
  await client.close()
  process.exit(1)
}
const pressed = await call('browser_press', { key: 'Enter' })
if (!pressed.ok) {
  await client.close()
  process.exit(1)
}
await call('browser_wait', { ms: 2500 })

// 5. Verify the result page.
const after = await call('browser_snapshot')
console.log(`result page contains query: ${after.text.includes('dsh-browser')}`)
console.log(`result page head: ${after.text.slice(0, 220).replace(/\s+/g, ' ')}`)

await client.close()
console.log('DONE: baidu write-path verification finished')
