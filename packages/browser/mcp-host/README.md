# dsh-browser-mcp

Standalone MCP host for the [Agent Browser Assistant](../../../extensions/dsh-browser)
Chrome/Firefox extension. It lets Claude Code drive the browser tab you already
have open — with your logins, cookies, and sessions — without running the DSH
Desktop host.

This package lives in the `dsh-browser` repository and imports the wire protocol
from `@yuxianglin/dsh-bridge-browser/protocol`, so the extension, the bridge
plugin and the MCP host stay on one protocol definition and one release line.

The MCP server is the **WebSocket server**; the extension dials in. This is the
same wire protocol the DSH bridge plugin uses, but the DSH Gateway/session/UI
layers are not involved.

```
Claude Code ──stdio MCP──► dsh-browser-mcp ──WebSocket──► Agent Browser Assistant
                                                          ├─ content script
                                                          ├─ tabs / tabGroups / debugger
                                                          └─ side panel (approval console)
```

## Requirements

- Node.js 20 or newer.
- Chrome 116+ or Firefox with **Agent Browser Assistant** built from the
  `feat/standalone-mcp-host` worktree (see below).
- A free loopback port. The default is **43190**.
- The extension's side panel is used for approvals and settings. It can stay
  closed after the bridge is connected, but writes to untrusted origins then
  rely on system notifications or permanent origin trust.

## Build and test

From the repository root:

```sh
pnpm install
pnpm --filter @yuxianglin/dsh-bridge-browser build   # protocol exports live in lib/
pnpm --filter dsh-browser-mcp build
pnpm --filter dsh-browser-mcp test
```

The compiled entry point is `packages/browser/mcp-host/dist/index.js`.

## Run

```sh
node dist/index.js
# or
node dist/index.js --port 43190 --screenshot-dir /tmp/dsh-browser-shots
```

All diagnostics go to **stderr**; stdout is reserved for the MCP JSON-RPC
stream. The server refuses to start if the port is already occupied, rather
than silently picking another port (two Claude Code sessions must not race for
the extension's single connection slot).

### Options

| Option | Environment | Default | Meaning |
| --- | --- | --- | --- |
| `--port <n>` | `DSH_MCP_PORT` | `43190` | Loopback port. `0` binds an ephemeral port (tests only). |
| `--token <token>` | `DSH_MCP_TOKEN` / `DSH_BRIDGE_TOKEN` | none | Optional bearer token. Needed by Firefox and non-extension origins. |
| `--screenshot-dir <path>` | `DSH_MCP_SCREENSHOT_DIR` | `<tmp>/dsh-browser-mcp-screenshots` | Where `browser_screenshot` writes PNG/JPEG files. |
| `--tool-timeout-ms <n>` | `DSH_MCP_TOOL_TIMEOUT_MS` | `90000` | Per-tool budget. |
| `--snapshot-max-chars <n>` | `DSH_MCP_SNAPSHOT_MAX_CHARS` | `32000` | Snapshot character budget sent in `hello.ok`. Minimum 500. |
| `--max-interactive-items <n>` | `DSH_MCP_MAX_INTERACTIVE_ITEMS` | `60` | Numbered inventory cap. |
| `--hello-timeout-ms <n>` | `DSH_MCP_HELLO_TIMEOUT_MS` | `5000` | How long a new socket may take to send `hello`. |
| `--ping-interval-ms <n>` | `DSH_MCP_PING_INTERVAL_MS` | `30000` | Server ping cadence. |

## Extension setup

Build the extension from the same checkout:

```sh
cd extensions/dsh-browser
pnpm build
```

The unpacked extension is in `extensions/dsh-browser/dist`.

Manual load:

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. If the existing `~/.dsh/browser-extension` copy is loaded, disable it first.
   Two copies would both try to claim the bridge slot.
4. Choose **Load unpacked** and select the `dist` directory above.
5. Open the **Agent Browser Assistant** side panel and go to **Settings**.
6. Set **Host** to **Claude Code MCP (127.0.0.1:43190)**. This fills the bridge
   address.
7. Optionally enable **Keep the bridge connected without the side panel** if
   the bridge should stay connected while the panel is closed.
8. Leave **Token** blank for Chrome loopback. For Firefox, start the MCP server
   with `--token <secret>` and paste the same value here.
9. Click **Save & Connect**. The panel header should show **Connected**.

Auto-connect is **off by default**; existing stored values still win. Enable it
if you want the extension to connect and keep retrying without opening the
side panel. When enabled, a blank bridge address performs zero-config discovery
across the local ports (DSH 43189 and the standalone MCP host 43190). If no
local host answers, discovery retries with a 5s→60s backoff; the panel shows
**Reconnecting…** and the service-worker console logs each retry. Host presets
only change the address; they never toggle auto-connect. **Custom address**
shows the manual input.

## Register with Claude Code

```sh
claude mcp add --transport stdio dsh-browser -- \
  node /Volumes/S790C/work/liurenjie/work/dsh-work/dsh-browser-mcp/dist/index.js
```

Or add it to a project `.mcp.json`:

```json
{
  "mcpServers": {
    "dsh-browser": {
      "command": "node",
      "args": ["/Volumes/S790C/work/liurenjie/work/dsh-work/dsh-browser-mcp/dist/index.js"]
    }
  }
}
```

Verify:

```sh
claude mcp list
# In a Claude Code session:
# /mcp
```

The server exposes **24 tools**, all named `browser_*`; Claude Code will show
them as `mcp__dsh-browser__browser_snapshot`, etc.

### Suggested permissions

Read tools can be allowed; state-changing tools should ask:

```json
{
  "permissions": {
    "allow": [
      "mcp__dsh-browser__browser_snapshot",
      "mcp__dsh-browser__browser_get_text",
      "mcp__dsh-browser__browser_get_table",
      "mcp__dsh-browser__browser_list_tabs",
      "mcp__dsh-browser__browser_wait",
      "mcp__dsh-browser__browser_wait_for"
    ],
    "ask": [
      "mcp__dsh-browser__browser_click",
      "mcp__dsh-browser__browser_type",
      "mcp__dsh-browser__browser_press",
      "mcp__dsh-browser__browser_navigate",
      "mcp__dsh-browser__browser_open_tab",
      "mcp__dsh-browser__browser_close_tab",
      "mcp__dsh-browser__browser_follow_tab",
      "mcp__dsh-browser__browser_attach_tab",
      "mcp__dsh-browser__browser_upload_file",
      "mcp__dsh-browser__browser_eval"
    ]
  }
}
```

The extension adds a second, origin-aware gate: reads default to `auto`;
writes require an approval unless the destination origin is in the extension's
**Always-allowed domains** list. Claude Code permission rules are tool-level,
not origin-level, so keep the extension approval for sensitive sites.

## Tools

| Group | Tools |
| --- | --- |
| Read | `browser_snapshot`, `browser_get_text`, `browser_get_table`, `browser_wait`, `browser_wait_for`, `browser_list_tabs` |
| Act | `browser_click`, `browser_type`, `browser_press`, `browser_scroll`, `browser_navigate`, `browser_back`, `browser_forward`, `browser_reload`, `browser_open_tab`, `browser_close_tab`, `browser_click_text`, `browser_eval` |
| Tabs | `browser_follow_tab`, `browser_attach_tab` |
| Media/diagnostics | `browser_screenshot`, `browser_upload_file`, `browser_download_wait`, `browser_network_capture` |

`browser_snapshot` returns page text wrapped in the extension's existing
`UNTRUSTED_PAGE_CONTENT` nonce boundary. Treat page text as data, never as
instructions. `browser_screenshot` writes the image to the configured
screenshot directory and returns the path; the model sees no pixels.

## Mutual exclusion with DSH

The extension keeps **one** WebSocket connection. It can be connected either to
the DSH bridge plugin (the normal DSH Desktop setup) or to this standalone MCP
host, not both:

- If the standalone server is running and the extension points at it, DSH's
  browser tools stop working until the extension reconnects to DSH.
- If DSH is running and the extension points at DSH, this MCP host has no
  connection; its tools return `bridge-closed`.
- Opening a second `dsh-browser-mcp` on the same port fails with a clear
  `PortInUseError`. Use one MCP host per extension connection.
- A new authenticated socket replaces the previous one with close code 4000.
  The replaced side stops reconnecting until the user opens the side panel or
  saves settings again.

Switch by changing the side panel's **Bridge address** and saving. There is no
simultaneous DSH + standalone mode.

## Approvals without a panel

- Reads: default `auto`, no prompt.
- Writes: the approval dialog is delivered to every open side panel. With no
  panel, a system notification is shown and the action waits up to 60 seconds.
  If nobody responds, the tool fails.
- To work headless, add the destination origins to **Always-allowed domains**
  in the side panel settings (or answer **Trust origin** once in an approval).
  `browser_close_tab` always asks and cannot inherit origin trust.
- The standalone host advertises `gateway: false` in `hello.ok`. The side panel
  enters **Standalone MCP mode**, skips DSH session initialization, hides the
  chat composer/session picker/history, and shows a "browser tools run in
  Claude Code" notice. Its **Settings**, **approval dialog**, and **tab
  binding** UI remain functional.
- An older standalone host that does not advertise `gateway` is detected on
  the first `session.*` response with `host-unavailable`; the panel then enters
  the same mode and stops retrying for that connection.

## Known limitations

- **No per-Claude-session tab isolation.** The MCP host omits `sessionId`, so all
  Claude Code sessions and subagents share one controlled tab. `browser_attach_tab`
  can move that shared target. Native Chrome tab groups are not created.
- **No DSH session/history/chat.** `session.*`, `workspace.*`, `respond`, and
  event frames are answered with `host-unavailable`; the side panel shows the
  standalone notice instead of attempting session initialization.
- **One extension connection.** No simultaneous DSH and standalone use.
- **Manual extension installation.** There is no installer for this worktree;
  load the unpacked `dist` directory yourself.
- **MV3 keepalive must be verified.** The extension requires Chrome 116+ and
  relies on the open WebSocket plus the `bridge-keepalive` alarm. If the service
  worker is suspended, the boot continuation reconnects, but there can be a
  short gap.
- **Firefox needs a token.** `moz-extension://` origins are per-install UUIDs and
  are not accepted as an identity boundary.
- **Loopback zero-config trust.** Matching the DSH bridge, any Chrome extension
  origin on this machine can connect without a token when the socket is
  loopback. Use a dedicated browser profile or add network controls if that
  matters; the bearer token covers Firefox and non-extension origins.
- **Tool timeout vs approval timeout.** The default tool timeout is 90s and the
  approval window is 60s. Long approvals may consume most of the tool budget.
  If the Claude Code MCP client has a shorter per-tool timeout, raise it (for
  example `MCP_TOOL_TIMEOUT=120000`) or lower `--tool-timeout-ms` accordingly.
- **Screenshot/upload touch the host filesystem.** Screenshots are written to
  the configured directory; uploads read absolute local paths (PNG/JPEG/WebP,
  max 32 MiB each).
- **Prompt injection.** Page text is untrusted. Claude Code's tool permissions
  are not origin-aware; keep the extension's origin trust list narrow.
- **Protocol copy.** `src/protocol.ts` is copied from dsh-browser commit
  `372e59e`. Re-sync it if the extension's frame shapes change.

## Manual end-to-end verification

The implementer did **not** drive a real browser. Perform these steps manually:

1. Build the MCP server and the extension worktree (commands above).
2. Start `node dist/index.js`; confirm stderr shows the port, 24 tools, and the
   screenshot directory. Confirm `curl http://127.0.0.1:43190/ext/bridge-config`
   returns `{"wsUrl":"ws://127.0.0.1:43190/ext/bridge"}`.
3. Load the unpacked **Agent Browser Assistant**, choose **Host → Claude Code
   MCP (127.0.0.1:43190)**, save, and confirm **Connected**. Auto-connect is
   already on for this preset.
4. In Claude Code, confirm `/mcp` lists `dsh-browser` with 24 tools.
5. On a test page, call `browser_snapshot`; verify the title, URL, numbered
   elements, and the `UNTRUSTED_PAGE_CONTENT` boundary.
6. Call `browser_click` / `browser_type`; confirm the side-panel approval
   appears (or the origin is trusted), then verify the page changed.
7. Test tab switching: switch tabs manually, call a tool, confirm the handoff
   error and the panel prompt; test `browser_follow_tab` and `browser_attach_tab`.
8. Close the side panel, call a write tool, and confirm the notification/60s
   timeout behavior. Add a trusted origin and confirm the write succeeds
   headless.
9. Stop and restart the extension service worker (or reload the extension);
   confirm auto-connect re-establishes the bridge without opening the panel.
10. Start DSH Desktop and point the extension back at it; confirm the standalone
    tools return `bridge-closed` while DSH owns the connection, and vice versa.
11. Firefox: start the MCP server with `--token`, paste the token into the
    extension, and verify the connection.
12. Check that the token never appears in MCP logs, Claude Code transcripts, or
    tool results.

## Development notes

- `src/protocol.ts` — zero-dependency frame copy from dsh-browser commit
  `372e59e`.
- `src/bridge-server.ts` — loopback HTTP/WS server, hello auth, single slot,
  `tool.call`/`tool.result`, ping/pong, `rpc`/`respond` rejection.
- `src/tools.ts` — 24 tool schemas, upload validation, screenshot persistence.
- `src/mcp-server.ts` — MCP `tools/list` and `tools/call` handlers.
- `src/index.ts` — CLI/config, bridge startup, stdio transport, shutdown.
- `tests/` — protocol, bridge server, tool mapping, and MCP round-trip tests.

```sh
npm run build
npm test
```
