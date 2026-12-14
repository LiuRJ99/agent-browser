#!/usr/bin/env node
/** Local page: file upload + download_wait on the latest extension build. */
import { createServer } from 'node:http'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const WORK = '/tmp/dsh-browser-e2e'
const PORT = 43203
const UPLOAD = join(WORK, 'upload-test.png')
const PAYLOAD = 'dsh-browser download test\n'.repeat(200)

mkdirSync(WORK, { recursive: true })
writeFileSync(
  UPLOAD,
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
)

const page = `<!doctype html><html><head><meta charset="utf-8"><title>upload test</title></head><body>
<h1>upload test</h1>
<input type="file" id="file-input">
<a id="download-link" href="/sample.txt" download="dsh-browser-sample.txt">download sample</a>
</body></html>`
const server = createServer((req, res) => {
  if (req.url === '/test.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(page)
    return
  }
  if (req.url === '/sample.txt') {
    res.writeHead(200, {
      'content-type': 'text/plain',
      'content-length': String(Buffer.byteLength(PAYLOAD)),
      'content-disposition': 'attachment; filename="dsh-browser-sample.txt"',
    })
    res.end(PAYLOAD)
    return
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
const client = new Client({ name: 'local-upload', version: '0.0.0' })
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
    server.close()
    process.exit(1)
  }
  await sleep(1500)
}

const opened = await call('browser_open_tab', { url: `http://127.0.0.1:${PORT}/test.html`, active: false })
if (!opened.ok) {
  await client.close()
  server.close()
  process.exit(1)
}
await call('browser_wait', { ms: 800 })

const listed = await call('browser_list_tabs')
const tabs = parseTabs(listed.text) ?? []
const local = tabs.find((tab) => (tab.url ?? '').includes(`127.0.0.1:${PORT}`))
console.log(`local tab: ${local === undefined ? 'none' : local.tabId}`)
if (local !== undefined) {
  await call('browser_follow_tab', { tabId: local.tabId })
  const snap = await call('browser_snapshot')
  console.log(`snapshot: ${snap.text.slice(0, 500).replace(/\s+/g, ' ')}`)
  const fileIndex = Number(snap.text.match(/^\s*\[(\d+)\][^\n]*\bfile\b/im)?.[1] ?? NaN)
  const downloadIndex = Number(snap.text.match(/\[(\d+)\][^\n]*download sample/i)?.[1] ?? NaN)
  console.log(`file index: ${Number.isNaN(fileIndex) ? 'not found' : fileIndex}, download index: ${Number.isNaN(downloadIndex) ? 'not found' : downloadIndex}`)

  if (!Number.isNaN(fileIndex)) {
    const uploaded = await call('browser_upload_file', { index: fileIndex, files: [UPLOAD] })
    console.log(`upload result: ${uploaded.text.slice(0, 200).replace(/\s+/g, ' ')}`)
  }
  if (!Number.isNaN(downloadIndex)) {
    const clicked = await call('browser_click', { index: downloadIndex })
    if (clicked.ok) {
      const waited = await call('browser_download_wait', { timeoutMs: 30000 })
      const path = waited.text.match(/\/[^\s"'()]+/)?.[0]
      console.log(`download: ${path ?? 'not found'}, exists: ${path !== undefined && existsSync(path)}, bytes: ${path !== undefined && existsSync(path) ? statSync(path).size : 0}`)
    }
  }
}

await client.close()
server.close()
console.log('DONE: local upload/download verification finished')
