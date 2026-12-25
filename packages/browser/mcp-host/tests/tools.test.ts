import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_UPLOAD_FILE_BYTES,
  TOOL_DEFINITIONS,
  ToolArgumentError,
  mapToolResult,
  prepareToolArgs,
  validateUploadArgs,
} from '../src/tools.js'

const tempDirs: string[] = []

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-browser-mcp-test-'))
  tempDirs.push(directory)
  return directory
}

describe('tool definitions', () => {
  it('explains the approval window and independent client bindings', () => {
    const attach = TOOL_DEFINITIONS.find(tool => tool.name === 'browser_attach_tab')
    expect(attach?.description).toContain('BEFORE calling')
    expect(attach?.description).toContain('60s')
    expect(attach?.description).toContain('agent-browser side panel')
    expect(attach?.description).toContain('Each MCP client binds independently')
  })

  it('exposes all 24 browser tools with unique names', () => {
    expect(TOOL_DEFINITIONS).toHaveLength(24)
    const names = TOOL_DEFINITIONS.map((tool) => tool.name)
    expect(new Set(names).size).toBe(24)
    expect(names).toEqual(expect.arrayContaining([
      'browser_snapshot',
      'browser_click',
      'browser_type',
      'browser_upload_file',
      'browser_screenshot',
      'browser_attach_tab',
      'browser_eval',
      'browser_network_capture',
    ]))
  })

  it('declares required parameters for the core actions', () => {
    const required = (name: string): string[] => {
      const tool = TOOL_DEFINITIONS.find((candidate) => candidate.name === name)
      if (tool === undefined) throw new Error(`missing tool ${name}`)
      return tool.inputSchema.required ?? []
    }
    expect(required('browser_click')).toEqual(['index'])
    expect(required('browser_type')).toEqual(['index', 'text'])
    expect(required('browser_navigate')).toEqual(['url'])
    expect(required('browser_upload_file')).toEqual(['index', 'files'])
    expect(required('browser_eval')).toEqual(['expression'])
    expect(required('browser_snapshot')).toEqual([])
  })

  it('marks read tools read-only and actions destructive', () => {
    const annotation = (name: string): Record<string, unknown> | undefined => {
      const tool = TOOL_DEFINITIONS.find((candidate) => candidate.name === name)
      return tool?.annotations
    }
    expect(annotation('browser_snapshot')).toMatchObject({ readOnlyHint: true })
    expect(annotation('browser_click')).toMatchObject({ destructiveHint: true })
    expect(annotation('browser_navigate')).toMatchObject({ openWorldHint: true })
  })
})

describe('result mapping', () => {
  it('passes extension text through unchanged', async () => {
    await expect(mapToolResult('browser_snapshot', { text: 'Title: Test' }, '/unused', {})).resolves.toBe('Title: Test')
  })

  it('reports a missing text payload', async () => {
    await expect(mapToolResult('browser_get_text', { ok: true }, '/unused', {})).resolves.toContain('returned no text')
  })

  it('writes screenshots to disk and returns the path', async () => {
    const directory = await tempDir()
    const result = await mapToolResult(
      'browser_screenshot',
      { data: Buffer.from('fake-png').toString('base64') },
      directory,
      { format: 'png' },
    )
    expect(result).toMatch(/^Screenshot saved: /)
    const file = result.slice('Screenshot saved: '.length)
    expect(await readFile(file, 'utf8')).toBe('fake-png')
    expect(file.endsWith('.png')).toBe(true)
  })

  it('uses the jpg extension for jpeg screenshots', async () => {
    const directory = await tempDir()
    const result = await mapToolResult(
      'browser_screenshot',
      { data: Buffer.from('fake-jpeg').toString('base64') },
      directory,
      { format: 'jpeg' },
    )
    expect(result.endsWith('.jpg')).toBe(true)
  })

  it('reports missing screenshot data', async () => {
    await expect(mapToolResult('browser_screenshot', {}, '/unused', {})).resolves.toContain('returned no image data')
  })
})

describe('upload validation', () => {
  it('accepts an absolute PNG and injects redacted file metadata', async () => {
    const directory = await tempDir()
    const file = join(directory, 'avatar.png')
    await writeFile(file, 'image-bytes')
    const args = await validateUploadArgs({ index: 3, files: [file] })
    expect(args).toMatchObject({
      index: 3,
      files: [file],
      fileMetadata: [{ name: 'avatar.png', size: 11 }],
    })
  })

  it('rejects relative paths', async () => {
    await expect(validateUploadArgs({ index: 0, files: ['relative.png'] })).rejects.toBeInstanceOf(ToolArgumentError)
  })

  it('rejects unsupported extensions', async () => {
    const directory = await tempDir()
    const file = join(directory, 'script.exe')
    await writeFile(file, 'x')
    await expect(validateUploadArgs({ index: 0, files: [file] })).rejects.toThrow(/must use one of/)
  })

  it('rejects missing files', async () => {
    const directory = await tempDir()
    await expect(validateUploadArgs({ index: 0, files: [join(directory, 'missing.png')] })).rejects.toThrow(/does not exist/)
  })

  it('rejects directories', async () => {
    const directory = await tempDir()
    await expect(validateUploadArgs({ index: 0, files: [directory] })).rejects.toThrow(/regular file|must use one of/)
  })

  it('rejects oversized files', async () => {
    const directory = await tempDir()
    const file = join(directory, 'huge.png')
    await writeFile(file, Buffer.alloc(MAX_UPLOAD_FILE_BYTES + 1))
    await expect(validateUploadArgs({ index: 0, files: [file] })).rejects.toThrow(/32 MiB/)
  })

  it('rejects invalid index and frame values', async () => {
    await expect(validateUploadArgs({ index: -1, files: [] })).rejects.toBeInstanceOf(ToolArgumentError)
    await expect(validateUploadArgs({ index: 0, frame: -1, files: [] })).rejects.toBeInstanceOf(ToolArgumentError)
    await expect(validateUploadArgs({ index: 0, replace: 'yes', files: [] })).rejects.toBeInstanceOf(ToolArgumentError)
  })

  it('passes non-upload arguments through', async () => {
    const args = { index: 1, frame: 0 }
    await expect(prepareToolArgs('browser_click', args)).resolves.toEqual(args)
  })
})
