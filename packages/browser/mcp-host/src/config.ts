/**
 * Configuration for the standalone dsh-browser MCP host.
 *
 * Every value can be supplied on the command line or through an environment
 * variable. The token is never logged.
 */

import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Default loopback port for the bridge WebSocket server. */
export const DEFAULT_PORT = 43190

/** Default per-tool-call budget (ms). */
export const DEFAULT_TOOL_TIMEOUT_MS = 90_000

/** Default rendered-snapshot character budget. */
export const DEFAULT_SNAPSHOT_MAX_CHARS = 32_000

/** Smallest snapshot budget that can carry both trust boundaries and page text. */
export const MIN_SNAPSHOT_MAX_CHARS = 500

/** Default maximum interactive inventory items per snapshot. */
export const DEFAULT_MAX_INTERACTIVE_ITEMS = 60

/** Seconds a fresh socket may take to present `hello` before it is closed. */
export const DEFAULT_HELLO_TIMEOUT_MS = 5_000

/** Server-side ping cadence. */
export const DEFAULT_PING_INTERVAL_MS = 30_000

/** Resolved runtime configuration. */
export interface Config {
  /** Loopback port; 0 binds an ephemeral port (tests only). */
  port: number
  /** Optional bearer token. When absent, loopback chrome-extension origins are accepted without one. */
  token?: string
  /** Directory where `browser_screenshot` writes captured images. */
  screenshotDir: string
  /** Per-tool-call timeout in ms. */
  toolTimeoutMs: number
  /** Snapshot character budget echoed in `hello.ok`. */
  snapshotMaxChars: number
  /** Snapshot inventory item budget echoed in `hello.ok`. */
  maxInteractiveItems: number
  /** Seconds a fresh socket may take to present `hello`. */
  helloTimeoutMs: number
  /** Server ping cadence in ms. */
  pingIntervalMs: number
}

/** Raised for invalid CLI/env configuration. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

/** Print usage text to stderr. */
export function usage(): string {
  return [
    'Usage: agent-browser-mcp [options]',
    '',
    'Options:',
    `  --port <n>                  Loopback port (default ${DEFAULT_PORT}; 0 = ephemeral for tests)`,
    '  --token <token>             Optional bearer token (or DSH_MCP_TOKEN / DSH_BRIDGE_TOKEN)',
    '  --screenshot-dir <path>     Screenshot output directory (or DSH_MCP_SCREENSHOT_DIR)',
    `  --tool-timeout-ms <n>       Per-tool timeout (default ${DEFAULT_TOOL_TIMEOUT_MS}; or DSH_MCP_TOOL_TIMEOUT_MS)`,
    `  --snapshot-max-chars <n>    Snapshot budget (default ${DEFAULT_SNAPSHOT_MAX_CHARS}; min ${MIN_SNAPSHOT_MAX_CHARS})`,
    `  --max-interactive-items <n> Inventory cap (default ${DEFAULT_MAX_INTERACTIVE_ITEMS})`,
    `  --hello-timeout-ms <n>      Hello deadline (default ${DEFAULT_HELLO_TIMEOUT_MS})`,
    `  --ping-interval-ms <n>      Ping cadence (default ${DEFAULT_PING_INTERVAL_MS})`,
    '  --help                      Print this help',
    '',
    'The server listens on 127.0.0.1 only. The Chrome extension connects to',
    'ws://127.0.0.1:<port>/ext/bridge (or ws://127.0.0.1:<port>, which the',
    'extension normalizes to the same path).',
  ].join('\n')
}

interface ParseResult {
  config: Config
  help: boolean
}

/**
 * Parse CLI arguments plus environment fallbacks.
 * @param argv - process.argv.slice(2).
 * @param env - environment (injectable for tests).
 * @returns resolved config, or help=true.
 */
export function parseConfig(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): ParseResult {
  const values = new Map<string, string>()
  let help = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!
    if (argument === '--help' || argument === '-h') {
      help = true
      continue
    }
    if (!argument.startsWith('--')) throw new ConfigError(`Unknown argument: ${argument}`)
    const equals = argument.indexOf('=')
    if (equals !== -1) {
      values.set(argument.slice(2, equals), argument.slice(equals + 1))
      continue
    }
    const key = argument.slice(2)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new ConfigError(`Missing value for --${key}`)
    values.set(key, value)
    index += 1
  }

  const port = integer(values.get('port') ?? env.DSH_MCP_PORT ?? String(DEFAULT_PORT), 'port', 0, 65_535)
  const toolTimeoutMs = integer(
    values.get('tool-timeout-ms') ?? env.DSH_MCP_TOOL_TIMEOUT_MS ?? String(DEFAULT_TOOL_TIMEOUT_MS),
    'tool-timeout-ms',
    1,
    Number.MAX_SAFE_INTEGER,
  )
  const snapshotMaxChars = integer(
    values.get('snapshot-max-chars') ?? env.DSH_MCP_SNAPSHOT_MAX_CHARS ?? String(DEFAULT_SNAPSHOT_MAX_CHARS),
    'snapshot-max-chars',
    MIN_SNAPSHOT_MAX_CHARS,
    Number.MAX_SAFE_INTEGER,
  )
  const maxInteractiveItems = integer(
    values.get('max-interactive-items') ?? env.DSH_MCP_MAX_INTERACTIVE_ITEMS ?? String(DEFAULT_MAX_INTERACTIVE_ITEMS),
    'max-interactive-items',
    1,
    Number.MAX_SAFE_INTEGER,
  )
  const helloTimeoutMs = integer(
    values.get('hello-timeout-ms') ?? env.DSH_MCP_HELLO_TIMEOUT_MS ?? String(DEFAULT_HELLO_TIMEOUT_MS),
    'hello-timeout-ms',
    1,
    Number.MAX_SAFE_INTEGER,
  )
  const pingIntervalMs = integer(
    values.get('ping-interval-ms') ?? env.DSH_MCP_PING_INTERVAL_MS ?? String(DEFAULT_PING_INTERVAL_MS),
    'ping-interval-ms',
    1,
    Number.MAX_SAFE_INTEGER,
  )
  const token = optionalString(values.get('token') ?? env.DSH_MCP_TOKEN ?? env.DSH_BRIDGE_TOKEN)
  const screenshotDir = values.get('screenshot-dir')
    ?? env.DSH_MCP_SCREENSHOT_DIR
    ?? join(tmpdir(), 'agent-browser-mcp-screenshots')
  if (screenshotDir.trim() === '') throw new ConfigError('screenshot-dir must not be empty')

  return {
    help,
    config: {
      port,
      ...(token === undefined ? {} : { token }),
      screenshotDir,
      toolTimeoutMs,
      snapshotMaxChars,
      maxInteractiveItems,
      helloTimeoutMs,
      pingIntervalMs,
    },
  }
}

function integer(text: string, name: string, min: number, max: number): number {
  if (!/^\d+$/.test(text)) throw new ConfigError(`${name} must be a non-negative integer`)
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

function optionalString(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === '' ? undefined : trimmed
}
