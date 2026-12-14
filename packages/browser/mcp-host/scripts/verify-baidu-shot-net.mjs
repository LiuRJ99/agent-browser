#!/usr/bin/env node
/** Open baidu in the background, then verify screenshot and network capture. */
import { existsSync, statSync } from 'node:fs'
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
const client = new Client({ name: 'baidu-shot-net', version: '0.0.0' })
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

const opened = await call('browser_open_tab', { url: 'https://www.baidu.com/', active: false })
if (!opened.ok) {
  await client.close()
  process.exit(1)
}
await call('browser_wait', { ms: 1500 })

const listed = await call('browser_list_tabs')
const tabs = parseTabs(listed.text) ?? []
const baidu = tabs.find((tab) => /baidu\.com/.test(tab.url ?? ''))
console.log(`baidu tab: ${baidu === undefined ? 'none' : baidu.tabId}`)
if (baidu !== undefined) {
  await call('browser_follow_tab', { tabId: baidu.tabId })
  await call('browser_wait', { ms: 800 })

  const viewport = await call('browser_screenshot', { fullPage: false, format: 'png' })
  const vp = viewport.text.match(/\/[^\s"'()]+\.(?:png|jpe?g)/i)?.[0]
  console.log(`viewport: ${vp ?? 'not found'}, exists: ${vp !== undefined && existsSync(vp)}, bytes: ${vp !== undefined && existsSync(vp) ? statSync(vp).size : 0}`)

  const full = await call('browser_screenshot', { fullPage: true, format: 'jpeg' })
  const fp = full.text.match(/\/[^\s"'()]+\.(?:png|jpe?g)/i)?.[0]
  console.log(`fullpage: ${fp ?? 'not found'}, exists: ${fp !== undefined && existsSync(fp)}, bytes: ${fp !== undefined && existsSync(fp) ? statSync(fp).size : 0}`)

  const capture = await call('browser_network_capture', { durationMs: 3000, maxResponses: 10 })
  console.log(`capture length: ${capture.text.length}`)
  console.log(`capture head: ${capture.text.slice(0, 220).replace(/\s+/g, ' ')}`)
}

await client.close()
console.log('DONE: baidu screenshot/network verification finished')
