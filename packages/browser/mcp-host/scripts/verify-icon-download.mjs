#!/usr/bin/env node
/**
 * Use the real browser to review icon candidates and download one.
 *
 * Serves a local preview page with four PNGs, opens it through MCP, snapshots
 * the page, clicks the download link, and waits for the download to finish.
 * Verifies snapshot + click + download_wait in one flow.
 */
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const ICON_DIR = '/tmp/dsh-browser-icons'
const PORT = 43202
const CHOICE = 'robot'
const icons = ['robot', 'globe', 'compass', 'magnifier']

const previewHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Agent Browser Assistant icon candidates</title></head>
<body><h1>Icon candidates</h1>
${icons.map((name) => `<p><img src="/icons/${name}.png" width="72" height="72" alt="${name} icon"> <a href="/icons/${name}.png" download="agent-browser-icon-${name}.png">download ${name}</a></p>`).join('\n')}
</body></html>`

const server = createServer((req, res) => {
  if (req.url === '/preview.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(previewHtml)
    return
  }
  const match = req.url?.match(/^\/icons\/([a-z]+)\.png$/)
  if (match !== null && icons.includes(match[1])) {
    try {
      const data = readFileSync(join(ICON_DIR, `${match[1]}.png`))
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(data.length) })
      res.end(data)
      return
    } catch {
      // fall through
    }
  }
  res.writeHead(404).end()
})
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/index.js'],
  cwd: root,
  stderr: 'inherit',
})
const client = new Client({ name: 'icon-download-verify', version: '0.0.0' })
await client.connect(transport)

const textOf = (result) =>
  (result.content ?? []).filter((item) => item.type === 'text').map((item) => item.text).join('\n')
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

const { tools } = await client.listTools()
console.log(`tools/list: ${tools.length}`)
for (let attempt = 1; attempt <= 20; attempt += 1) {
  const result = await client.callTool({ name: 'browser_list_tabs', arguments: {} })
  if (result.isError !== true) break
  if (attempt === 20) {
    console.error('FAILED: extension did not reconnect')
    await client.close()
    server.close()
    process.exit(1)
  }
  await sleep(1500)
}

const opened = await call('browser_open_tab', { url: `http://127.0.0.1:${PORT}/preview.html`, active: false })
if (!opened.ok) {
  await client.close()
  server.close()
  process.exit(1)
}
await call('browser_wait', { ms: 800 })

const listed = await call('browser_list_tabs')
const tabs = parseTabs(listed.text) ?? []
const preview = tabs.find((tab) => (tab.url ?? '').includes(`127.0.0.1:${PORT}`))
console.log(`preview tab: ${preview === undefined ? 'none' : preview.tabId}`)
if (preview !== undefined) {
  await call('browser_follow_tab', { tabId: preview.tabId })
  const snap = await call('browser_snapshot')
  console.log(`snapshot head: ${snap.text.slice(0, 500).replace(/\s+/g, ' ')}`)
  const linkIndex = Number(snap.text.match(new RegExp(`\\[(\\d+)\\][^\\n]*download ${CHOICE}`, 'i'))?.[1] ?? NaN)
  console.log(`download link index: ${Number.isNaN(linkIndex) ? 'not found' : linkIndex}`)
  if (!Number.isNaN(linkIndex)) {
    const clicked = await call('browser_click', { index: linkIndex })
    if (clicked.ok) {
      const waited = await call('browser_download_wait', { timeoutMs: 30000 })
      const path = waited.text.match(/\/[^\s"'()]+/)?.[0]
      console.log(`download path: ${path ?? 'not found'}, exists: ${path !== undefined && existsSync(path)}`)
      if (path !== undefined && existsSync(path)) console.log(`download bytes: ${statSync(path).size}`)
    }
  }
}

await client.close()
server.close()
console.log('DONE: icon preview and download verification finished')
