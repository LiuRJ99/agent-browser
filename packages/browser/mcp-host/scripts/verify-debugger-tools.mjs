#!/usr/bin/env node
/**
 * Real-browser checks for the debugger-backed tools.
 *
 * 1. baidu.com: viewport + full-page screenshot, XHR/fetch network capture.
 * 2. local test page: file upload and download-wait.
 *
 * Write actions (open_tab / upload / click) trigger side-panel approvals.
 * Only prints short summaries and local paths, never page content.
 */
import { createServer } from 'node:http'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const WORK_DIR = '/tmp/dsh-browser-e2e'
const LOCAL_PORT = 43201
const UPLOAD_FILE = join(WORK_DIR, 'upload-test.png')
const DOWNLOAD_PAYLOAD = 'dsh-browser download test\n'.repeat(200)

mkdirSync(WORK_DIR, { recursive: true })
writeFileSync(
  UPLOAD_FILE,
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
)

const testPage = `<!doctype html><html><head><meta charset="utf-8"><title>dsh-browser e2e test</title></head><body>
<h1>dsh-browser e2e test page</h1>
<label>Upload: <input type="file" id="file-input"></label>
<p><a id="download-link" href="/sample.txt" download="dsh-browser-sample.txt">download sample</a></p>
</body></html>`

const localServer = createServer((req, res) => {
  if (req.url === '/test.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(testPage)
    return
  }
  if (req.url === '/sample.txt') {
    res.writeHead(200, {
      'content-type': 'text/plain',
      'content-length': String(Buffer.byteLength(DOWNLOAD_PAYLOAD)),
      'content-disposition': 'attachment; filename="dsh-browser-sample.txt"',
    })
    res.end(DOWNLOAD_PAYLOAD)
    return
  }
  res.writeHead(404).end()
})
await new Promise((resolve) => localServer.listen(LOCAL_PORT, '127.0.0.1', resolve))

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/index.js'],
  cwd: root,
  stderr: 'inherit',
})
const client = new Client({ name: 'debugger-tools-verify', version: '0.0.0' })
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
  console.log(`[${name}] ${ok ? 'OK' : 'ERROR'}${ok ? '' : `: ${text.slice(0, 200)}`}`)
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
const openAndFollow = async (url) => {
  const opened = await call('browser_open_tab', { url, active: false })
  if (!opened.ok) return null
  await call('browser_wait', { ms: 1500 })
  const listed = await call('browser_list_tabs')
  const tabs = parseTabs(listed.text) ?? []
  const target = tabs.find((tab) => tab.url?.startsWith(url.replace(/\/$/, '')))
  if (target === undefined) return null
  const followed = await call('browser_follow_tab', { tabId: target.tabId })
  return followed.ok ? target.tabId : null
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
    localServer.close()
    process.exit(1)
  }
  await sleep(1500)
}

// ---------- baidu: screenshot + network capture ----------
let listed = await call('browser_list_tabs')
let tabs = parseTabs(listed.text) ?? []
let baidu = tabs.find((tab) => /baidu\.com/.test(tab.url ?? ''))
if (baidu === undefined) {
  const tabId = await openAndFollow('https://www.baidu.com/')
  baidu = tabId === null ? undefined : { tabId }
}
if (baidu !== undefined) {
  await call('browser_follow_tab', { tabId: baidu.tabId })
  await call('browser_wait', { ms: 800 })

  const shot = await call('browser_screenshot', { fullPage: false, format: 'png' })
  const shotPath = shot.text.match(/\/[^\s"'()]+\.(?:png|jpe?g)/i)?.[0]
  console.log(`screenshot path: ${shotPath ?? 'not found'}, exists: ${shotPath !== undefined && existsSync(shotPath)}`)
  if (shotPath !== undefined && existsSync(shotPath)) {
    console.log(`screenshot bytes: ${statSync(shotPath).size}`)
  }

  const full = await call('browser_screenshot', { fullPage: true, format: 'jpeg' })
  const fullPath = full.text.match(/\/[^\s"'()]+\.(?:png|jpe?g)/i)?.[0]
  console.log(`fullpage path: ${fullPath ?? 'not found'}, exists: ${fullPath !== undefined && existsSync(fullPath)}`)
  if (fullPath !== undefined && existsSync(fullPath)) {
    console.log(`fullpage bytes: ${statSync(fullPath).size}`)
  }

  const capture = await call('browser_network_capture', { durationMs: 3000, maxResponses: 10 })
  console.log(`network capture length: ${capture.text.length}`)
  console.log(`network capture head: ${capture.text.slice(0, 220).replace(/\s+/g, ' ')}`)
} else {
  console.log('baidu tab unavailable; skipped screenshot/network tests')
}

// ---------- local page: upload + download ----------
const localTabId = await openAndFollow(`http://127.0.0.1:${LOCAL_PORT}/test.html`)
console.log(`local test tab: ${localTabId === null ? 'none' : localTabId}`)
if (localTabId !== null) {
  const snap = await call('browser_snapshot')
  const snapshotText = snap.text
  console.log(`local snapshot head: ${snapshotText.slice(0, 900).replace(/\s+/g, ' ')}`)

  const fileIndex =
    Number(snapshotText.match(/^\s*\[(\d+)\][^\n]*\bfile\b/im)?.[1] ?? NaN)
  const downloadIndex =
    Number(snapshotText.match(/\[(\d+)\][^\n]*download sample/i)?.[1] ?? NaN)
  console.log(`file input index: ${Number.isNaN(fileIndex) ? 'not found' : fileIndex}`)
  console.log(`download link index: ${Number.isNaN(downloadIndex) ? 'not found' : downloadIndex}`)

  if (!Number.isNaN(fileIndex)) {
    const uploaded = await call('browser_upload_file', { index: fileIndex, files: [UPLOAD_FILE] })
    console.log(`upload result: ${uploaded.text.slice(0, 160).replace(/\s+/g, ' ')}`)
  }

  if (!Number.isNaN(downloadIndex)) {
    const clicked = await call('browser_click', { index: downloadIndex })
    if (clicked.ok) {
      const waited = await call('browser_download_wait', { timeoutMs: 30000 })
      const filePath = waited.text.match(/\/[^\s"'()]+/)?.[0]
      console.log(`download path: ${filePath ?? 'not found'}, exists: ${filePath !== undefined && existsSync(filePath)}`)
      if (filePath !== undefined && existsSync(filePath)) {
        console.log(`download bytes: ${statSync(filePath).size}`)
      }
    }
  }
}

await client.close()
localServer.close()
console.log('DONE: debugger tool verification finished')
