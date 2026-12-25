# agent-browser-mcp

Standalone MCP host for the [agent-browser](../../../extensions/dsh-browser)
Chrome/Firefox extension. It lets Claude Code drive the browser tab you already
have open — with your logins, cookies, and sessions — without running the DSH
Desktop host.

This package lives in the `agent-browser` repository and imports the wire protocol
from `@yuxianglin/dsh-bridge-browser/protocol`, so the extension, the bridge
plugin and the MCP host stay on one protocol definition and one release line.

The MCP server is the **WebSocket server**; the extension dials in. This is the
same wire protocol the DSH bridge plugin uses, but the DSH Gateway/session/UI
layers are not involved.

```
Claude Code ──stdio MCP──► agent-browser-mcp ──WebSocket──► agent-browser
                                                          ├─ content script
                                                          ├─ tabs / tabGroups / debugger
                                                          └─ side panel (approval console)
```

## Requirements

- Node.js 20 or newer.
- Chrome 116+ or Firefox with **agent-browser** built from this repository (see below).
- A free loopback port. The default is **43190**.
- The extension's side panel is used for approvals and settings. It can stay
  closed after the bridge is connected, but writes to untrusted origins then
  rely on system notifications or permanent origin trust.

## Build and test

From the repository root:

```sh
pnpm install
pnpm --filter @yuxianglin/dsh-bridge-browser build   # protocol exports live in lib/
pnpm --filter agent-browser-mcp build
pnpm --filter agent-browser-mcp test
```

The compiled entry point is `packages/browser/mcp-host/dist/index.js`.

## Run

```sh
node dist/index.js
# or
node dist/index.js --port 43190 --screenshot-dir /tmp/dsh-browser-shots
```

All diagnostics go to **stderr**; stdout is reserved for the MCP JSON-RPC
stream. On macOS and Linux, clients with the same configuration share one loopback
WebSocket server. Each stdio client has a private MCP connection over a
user-owned Unix socket. A different configuration or unrelated service using
the port causes startup to fail. Windows and ephemeral ports use an exclusive
listener per process. Closing stdin releases the client. The shared listener
stops after 500 ms without clients.

### Options

| Option | Environment | Default | Meaning |
| --- | --- | --- | --- |
| `--port <n>` | `DSH_MCP_PORT` | `43190` | Loopback port. `0` binds an ephemeral port (tests only). |
| `--token <token>` | `DSH_MCP_TOKEN` / `DSH_BRIDGE_TOKEN` | none | Optional bearer token. Needed by Firefox and non-extension origins. |
| `--screenshot-dir <path>` | `DSH_MCP_SCREENSHOT_DIR` | `<tmp>/agent-browser-mcp-screenshots` | Where `browser_screenshot` writes PNG/JPEG files. |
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
5. Open the **agent-browser** side panel and go to **Settings**.
6. Set **Host** to **Claude Code MCP (127.0.0.1:43190)**. This fills the bridge
   address.
7. Optionally enable **Keep the bridge connected without the side panel** if
   the bridge should stay connected while the panel is closed.
8. Leave **Token** blank for Chrome loopback. For Firefox, start the MCP server
   with `--token <secret>` and paste the same value here.
9. Click **Save & Connect**. The panel header should show **Connected**.

Choose **DSH + Claude Code / App** for simultaneous connections. DSH uses
port 43189 and the MCP connection uses 43190 with separate credentials.
Background auto-connect remains opt-in. Saving explicitly retries a stopped
connection. A blank DSH address never falls back to the Claude listener.

## Register with Claude Code

```sh
claude mcp add --transport stdio agent-browser -- \
  node /absolute/path/to/agent-browser/packages/browser/mcp-host/dist/index.js
```

Or add it to a project `.mcp.json`:

```json
{
  "mcpServers": {
    "agent-browser": {
      "command": "node",
      "args": ["/absolute/path/to/agent-browser/packages/browser/mcp-host/dist/index.js"]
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
them as `mcp__agent-browser__browser_snapshot`, etc.

### Suggested permissions

Read tools can be allowed; state-changing tools should ask:

```json
{
  "permissions": {
    "allow": [
      "mcp__agent-browser__browser_snapshot",
      "mcp__agent-browser__browser_get_text",
      "mcp__agent-browser__browser_get_table",
      "mcp__agent-browser__browser_list_tabs",
      "mcp__agent-browser__browser_wait",
      "mcp__agent-browser__browser_wait_for"
    ],
    "ask": [
      "mcp__agent-browser__browser_click",
      "mcp__agent-browser__browser_type",
      "mcp__agent-browser__browser_press",
      "mcp__agent-browser__browser_navigate",
      "mcp__agent-browser__browser_open_tab",
      "mcp__agent-browser__browser_close_tab",
      "mcp__agent-browser__browser_follow_tab",
      "mcp__agent-browser__browser_attach_tab",
      "mcp__agent-browser__browser_upload_file",
      "mcp__agent-browser__browser_eval"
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

## Connections and tab selection

Each MCP transport gets a unique client ID. The first page operation can
bind an unclaimed active tab. Use `browser_list_tabs` and `browser_attach_tab`
to explicitly share a tab, or `browser_open_tab` for a new one. The extension
keeps one target per client. A tab busy with another page operation rejects
competing calls. Closing a client releases its binding without closing the page.
Multiple conversations multiplexed by Claude onto one MCP connection still
share that client. Existing `dsh-browser` registrations can keep their key
and existing tool permissions. Do not register both names for the same client.

## Chrome tab groups

With native tab groups, `browser_open_tab` opens in the background by default.
Pass `active: true` to focus the new tab. Set `groupTitle` to a short public
role or task label (up to 80 characters). Omit it to keep the current name.
`browser_list_tabs` marks group members with `inSessionGroup: true`.

Repeat the task label after reconnect or extension reload to resume an exact
match in the current window. Groups assigned to other live clients are skipped.
Among duplicate names, the attached tab's group wins, then the active tab's
group, then the first match. Existing tabs are never moved or closed.
Only the visual grouping is recovered. Each client chooses its own target
and receives its own approvals. List tabs first and attach to an existing
document by URL. Open distinct documents in separate tabs with the same
label. Use navigation only to intentionally replace the current page.

## Approvals without a panel

- Reads: default `auto`, no prompt.
- Writes: the approval dialog is delivered to every open side panel. The badge counts
  pending requests. With notifications enabled, the extension requests a system
  notification immediately if no panel receives the request, or after three
  seconds without confirmation from a visible panel in a focused window.
  The 60-second deadline starts when approval is requested. Reopening the panel
  does not reset it. Alert the user before retrying an expired request.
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

## Verification

Build the bridge protocol and MCP host first. Run `npm test`, `npm run selfcheck`,
and `npm run e2e-selftest` here. On macOS and Linux run `npm run verify:shared`
to race two stdio clients on an ephemeral test port, verify distinct session IDs,
close one client, confirm the other still works, and check final port release.
The tests use simulated extension responses. To check a real setup, enable both
connections, confirm their status independently, and compare browser_list_tabs
with the active browser before approving any write.
