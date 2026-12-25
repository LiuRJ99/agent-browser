// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 3
  static instances: FakeWebSocket[] = []

  readyState = FakeWebSocket.CONNECTING

  constructor(readonly url: string) {
    super()
    FakeWebSocket.instances.push(this)
  }

  send(_data: string): void {}

  open(): void {
    this.readyState = FakeWebSocket.OPEN
    this.dispatchEvent(new Event('open'))
  }

  receive(frame: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }))
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === FakeWebSocket.CLOSED) return
    this.readyState = FakeWebSocket.CLOSED
    this.dispatchEvent(new CloseEvent('close', { code, reason }))
  }
}

function chromeEvent<T extends unknown[]>() {
  const listeners = new Set<(...args: T) => void>()
  return {
    addListener: vi.fn((listener: (...args: T) => void) => { listeners.add(listener) }),
    emit: (...args: T) => { for (const listener of listeners) listener(...args) },
  }
}

function panelPort() {
  const onMessage = chromeEvent<[unknown]>()
  const onDisconnect = chromeEvent<[]>()
  const port = {
    name: 'dsh-panel',
    postMessage: vi.fn(),
    onMessage,
    onDisconnect,
  } as unknown as chrome.runtime.Port
  return { onDisconnect, onMessage, port }
}

function mockChrome(options: {
  localSet?: (items: Record<string, unknown>) => Promise<void>
  settings?: Record<string, unknown>
} = {}) {
  const onConnect = chromeEvent<[chrome.runtime.Port]>()
  const onAlarm = chromeEvent<[chrome.alarms.Alarm]>()
  const alarms = {
    create: vi.fn(),
    clear: vi.fn(async () => true),
    onAlarm,
  }
  vi.stubGlobal('chrome', {
    alarms,
    notifications: {
      create: vi.fn(async () => ''),
      clear: vi.fn(async () => true),
      onClicked: chromeEvent<[string]>(),
    },
    runtime: {
      id: 'test-extension',
      getURL: (path: string) => `chrome-extension://test/${path}`,
      onConnect,
      onMessage: chromeEvent<[unknown, chrome.runtime.MessageSender, (response: unknown) => void]>(),
    },
    sidePanel: {
      open: vi.fn(async () => {}),
      setPanelBehavior: vi.fn(async () => {}),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({ dshSettings: options.settings ?? {} })),
        set: vi.fn(options.localSet ?? (async () => {})),
      },
      session: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
      },
    },
    tabs: {
      get: vi.fn(async (tabId: number) => ({ id: tabId, windowId: 1, title: 'Tab', url: 'https://example.com/' })),
      query: vi.fn(async () => [{ id: 1, windowId: 1, title: 'Tab', url: 'https://example.com/' }]),
      sendMessage: vi.fn(async () => {}),
      onActivated: chromeEvent<[{ tabId: number; windowId: number }]>(),
      onUpdated: chromeEvent<[number, chrome.tabs.TabChangeInfo, chrome.tabs.Tab]>(),
      onReplaced: chromeEvent<[number, number]>(),
      onRemoved: chromeEvent<[number]>(),
    },
    webNavigation: {
      onCommitted: chromeEvent<[{ tabId: number; frameId: number }]>(),
    },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: chromeEvent<[number]>(),
      onRemoved: chromeEvent<[number]>(),
    },
  } as unknown as typeof chrome)
  return { alarms, onConnect }
}

afterEach(() => {
  vi.useRealTimers()
  vi.resetModules()
  vi.unstubAllGlobals()
  FakeWebSocket.instances = []
})

describe('background bridge lifecycle', () => {
  it('follows Desktop port changes through the stable discovery endpoint', async () => {
    vi.useFakeTimers()
    const chromeMock = mockChrome({ settings: { autoConnect: false } })
    let webPort = 49966
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const port = Number(new URL(String(input)).port)
      return port === 43189 || port === webPort
        ? new Response(JSON.stringify({ wsUrl: `ws://127.0.0.1:${webPort}/ext/bridge` }))
        : new Response(null, { status: 503 })
    }))
    vi.stubGlobal('WebSocket', FakeWebSocket)
    await import('../src/background/index.ts')
    const panel = panelPort()
    chromeMock.onConnect.emit(panel.port)
    await vi.advanceTimersByTimeAsync(0)
    const original = FakeWebSocket.instances[0]!
    expect(original.url).toBe('ws://127.0.0.1:49966/ext/bridge')
    original.open()
    await vi.advanceTimersByTimeAsync(0)
    original.receive({ t: 'hello.ok', caps: { textOnly: true, snapshotMaxChars: 32000, maxInteractiveItems: 60 } })
    await vi.advanceTimersByTimeAsync(0)

    webPort = 61967
    original.close()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(FakeWebSocket.instances[1]!.url).toBe('ws://127.0.0.1:61967/ext/bridge')
    panel.onDisconnect.emit()
  })

  it('keeps a manual address pinned instead of switching it to another Host', async () => {
    vi.useFakeTimers()
    const chromeMock = mockChrome({
      settings: { bridgeUrl: 'ws://127.0.0.1:49966/ext/bridge', autoConnect: false },
    })
    const fetchMock = vi.fn(async (_input: string | URL) => new Response(null, { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('WebSocket', FakeWebSocket)
    await import('../src/background/index.ts')
    const panel = panelPort()
    chromeMock.onConnect.emit(panel.port)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(3)
    expect(fetchMock.mock.calls.every(([input]) => String(input).startsWith('http://127.0.0.1:49966/'))).toBe(true)
    expect(FakeWebSocket.instances).toHaveLength(0)
    panel.onDisconnect.emit()
  })

  it('does not probe, connect, or arm keepalive by default (auto-connect off)', async () => {
    const chromeMock = mockChrome()
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      wsUrl: 'ws://127.0.0.1:3080/ext/bridge',
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('WebSocket', FakeWebSocket)

    await import('../src/background/index.ts')
    await vi.waitFor(() => { expect(chrome.storage.local.get).toHaveBeenCalled() })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(FakeWebSocket.instances).toHaveLength(0)
    expect(chromeMock.alarms.create).not.toHaveBeenCalled()
    expect(chromeMock.alarms.clear).toHaveBeenCalledWith('bridge-keepalive')
  })

  it('abandons an in-flight discovery when the last panel closes', async () => {
    const chromeMock = mockChrome({ settings: { autoConnect: false } })
    let finishDiscovery!: (response: Response) => void
    const fetchMock = vi.fn(async () => await new Promise<Response>((resolve) => {
      finishDiscovery = resolve
    }))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('WebSocket', FakeWebSocket)
    await import('../src/background/index.ts')
    chromeMock.alarms.clear.mockClear()

    const panel = panelPort()
    chromeMock.onConnect.emit(panel.port)
    await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalledOnce() })
    expect(chromeMock.alarms.create).toHaveBeenCalledWith('bridge-keepalive', { periodInMinutes: 0.5 })

    panel.onDisconnect.emit()
    finishDiscovery(new Response(null, { status: 503 }))
    await vi.waitFor(() => { expect(chromeMock.alarms.clear).toHaveBeenCalledWith('bridge-keepalive') })

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(FakeWebSocket.instances).toHaveLength(0)
  })

  it('does not let keepalive reclaim a bridge that replaced this client', async () => {
    const chromeMock = mockChrome({ settings: { autoConnect: false } })
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      wsUrl: 'ws://127.0.0.1:3080/ext/bridge',
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('WebSocket', FakeWebSocket)
    await import('../src/background/index.ts')

    const panel = panelPort()
    chromeMock.onConnect.emit(panel.port)
    await vi.waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
    const socket = FakeWebSocket.instances[0]!
    socket.open()
    await Promise.resolve()
    socket.receive({
      t: 'hello.ok',
      caps: { textOnly: true, snapshotMaxChars: 32_000, maxInteractiveItems: 60 },
    })
    await Promise.resolve()
    socket.close(4000, 'replaced')

    chromeMock.alarms.onAlarm.emit({ name: 'bridge-keepalive', scheduledTime: Date.now() })
    await new Promise((resolve) => { setTimeout(resolve, 0) })

    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('auto-connects to an explicitly configured bridge without a panel', async () => {
    vi.useFakeTimers()
    const chromeMock = mockChrome({
      settings: { bridgeUrl: 'ws://127.0.0.1:43190/ext/bridge', autoConnect: true },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      wsUrl: 'ws://127.0.0.1:43190/ext/bridge',
    }), { status: 200 })))
    vi.stubGlobal('WebSocket', FakeWebSocket)

    await import('../src/background/index.ts')
    await vi.advanceTimersByTimeAsync(0)

    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(FakeWebSocket.instances[0]!.url).toBe('ws://127.0.0.1:43190/ext/bridge')
    expect(chromeMock.alarms.create).toHaveBeenCalledWith('bridge-keepalive', { periodInMinutes: 0.5 })
  })

  it('auto-connects through discovery when manually enabled with a blank address', async () => {
    vi.useFakeTimers()
    const chromeMock = mockChrome({ settings: { autoConnect: true } })
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      wsUrl: 'ws://127.0.0.1:3080/ext/bridge',
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('WebSocket', FakeWebSocket)

    await import('../src/background/index.ts')
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchMock).toHaveBeenCalled()
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(FakeWebSocket.instances[0]!.url).toBe('ws://127.0.0.1:3080/ext/bridge')
    expect(chromeMock.alarms.create).toHaveBeenCalledWith('bridge-keepalive', { periodInMinutes: 0.5 })
  })

  it('keeps the bridge connection after the side panel closes with auto-connect on', async () => {
    vi.useFakeTimers()
    const chromeMock = mockChrome({ settings: { autoConnect: true } })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      wsUrl: 'ws://127.0.0.1:3080/ext/bridge',
    }), { status: 200 })))
    vi.stubGlobal('WebSocket', FakeWebSocket)

    await import('../src/background/index.ts')
    await vi.advanceTimersByTimeAsync(0)
    const socket = FakeWebSocket.instances[0]!
    socket.open()
    await vi.advanceTimersByTimeAsync(0)
    socket.receive({
      t: 'hello.ok',
      caps: { textOnly: true, snapshotMaxChars: 32_000, maxInteractiveItems: 60 },
    })
    await vi.advanceTimersByTimeAsync(0)

    const panel = panelPort()
    chromeMock.onConnect.emit(panel.port)
    await vi.advanceTimersByTimeAsync(0)
    panel.onDisconnect.emit()
    await vi.advanceTimersByTimeAsync(0)

    expect(socket.readyState).toBe(FakeWebSocket.OPEN)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('backs off discovery retries when auto-connect is on and no local bridge exists', async () => {
    vi.useFakeTimers()
    mockChrome({ settings: { autoConnect: true } })
    const fetchMock = vi.fn(async () => new Response(null, { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('WebSocket', FakeWebSocket)

    await import('../src/background/index.ts')
    const flush = async (): Promise<void> => {
      for (let index = 0; index < 20; index += 1) await vi.advanceTimersByTimeAsync(0)
    }
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(FakeWebSocket.instances).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(4_999)
    expect(fetchMock).toHaveBeenCalledTimes(5)

    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(10)

    await vi.advanceTimersByTimeAsync(10_000)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(15)
  })

  it('auto-connect reconnects after a transient socket loss without a panel', async () => {
    vi.useFakeTimers()
    mockChrome({
      settings: { bridgeUrl: 'ws://127.0.0.1:43190/ext/bridge', autoConnect: true },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      wsUrl: 'ws://127.0.0.1:43190/ext/bridge',
    }), { status: 200 })))
    vi.stubGlobal('WebSocket', FakeWebSocket)

    await import('../src/background/index.ts')
    await vi.advanceTimersByTimeAsync(0)
    const first = FakeWebSocket.instances[0]!
    first.open()
    await vi.advanceTimersByTimeAsync(0)
    first.receive({
      t: 'hello.ok',
      caps: { textOnly: true, snapshotMaxChars: 32_000, maxInteractiveItems: 60 },
    })
    await vi.advanceTimersByTimeAsync(0)

    first.close(1001, 'server closing')
    await vi.advanceTimersByTimeAsync(10_000)

    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(FakeWebSocket.instances[1]!.url).toBe('ws://127.0.0.1:43190/ext/bridge')
  })

  it('auto-connect does not reclaim a bridge that replaced this client', async () => {
    vi.useFakeTimers()
    const chromeMock = mockChrome({
      settings: { bridgeUrl: 'ws://127.0.0.1:43190/ext/bridge', autoConnect: true },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      wsUrl: 'ws://127.0.0.1:43190/ext/bridge',
    }), { status: 200 })))
    vi.stubGlobal('WebSocket', FakeWebSocket)

    await import('../src/background/index.ts')
    await vi.advanceTimersByTimeAsync(0)
    const socket = FakeWebSocket.instances[0]!
    socket.open()
    await vi.advanceTimersByTimeAsync(0)
    socket.receive({
      t: 'hello.ok',
      caps: { textOnly: true, snapshotMaxChars: 32_000, maxInteractiveItems: 60 },
    })
    await vi.advanceTimersByTimeAsync(0)
    socket.close(4000, 'replaced')

    chromeMock.alarms.onAlarm.emit({ name: 'bridge-keepalive', scheduledTime: Date.now() })
    await vi.advanceTimersByTimeAsync(0)

    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('invalidates stale connection settings when their save outlives the panel', async () => {
    let finishSettingsWrite!: () => void
    const settingsWrite = new Promise<void>((resolve) => { finishSettingsWrite = resolve })
    const chromeMock = mockChrome({
      localSet: async () => await settingsWrite,
      settings: { autoConnect: false },
    })
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      wsUrl: 'ws://127.0.0.1:3080/ext/bridge',
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('WebSocket', FakeWebSocket)
    await import('../src/background/index.ts')

    const panel = panelPort()
    chromeMock.onConnect.emit(panel.port)
    await vi.waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
    const originalSocket = FakeWebSocket.instances[0]!
    originalSocket.open()
    await Promise.resolve()
    originalSocket.receive({
      t: 'hello.ok',
      caps: { textOnly: true, snapshotMaxChars: 32_000, maxInteractiveItems: 60 },
    })
    await vi.waitFor(() => {
      expect(panel.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ state: 'connected' }))
    })

    panel.onMessage.emit({
      type: 'settings',
      settings: { bridgeUrl: 'ws://127.0.0.1:3081', token: 'new-token' },
    })
    await vi.waitFor(() => { expect(chrome.storage.local.set).toHaveBeenCalledOnce() })
    panel.onDisconnect.emit()
    expect(originalSocket.readyState).toBe(FakeWebSocket.OPEN)

    finishSettingsWrite()
    await vi.waitFor(() => { expect(originalSocket.readyState).toBe(FakeWebSocket.CLOSED) })

    const reopened = panelPort()
    chromeMock.onConnect.emit(reopened.port)
    await vi.waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(2) })
    expect(FakeWebSocket.instances[1]!.url).toBe('ws://127.0.0.1:3081/ext/bridge')
  })
})

describe('host isolation', () => {
  const mcp = 'ws://127.0.0.1:43190/ext/bridge'
  const dsh = 'ws://127.0.0.1:43189/ext/bridge'
  const tick = () => vi.advanceTimersByTimeAsync(0)
  async function handshake(socket: FakeWebSocket) {
    socket.open()
    await tick()
    socket.receive({ t: 'hello.ok', caps: { textOnly: true, snapshotMaxChars: 32000,
      maxInteractiveItems: 60, gateway: socket.url === dsh } })
    await tick()
  }

  it('waits for MCP startup, retries on demand, then reconnects after a host restart without disturbing DSH', async () => {
    vi.useFakeTimers()
    const mock = mockChrome({ settings: { bridgeHost: 'both', bridgeUrl: '' } })
    let online = false
    vi.stubGlobal('fetch', async (input: string | URL) => {
      if (new URL(input).port === '43189') return Response.json({ wsUrl: dsh })
      if (!online) throw new TypeError('connection refused')
      return Response.json({ wsUrl: mcp })
    })
    vi.stubGlobal('WebSocket', FakeWebSocket)
    await import('../src/background/index.ts')
    const panel = panelPort()
    mock.onConnect.emit(panel.port)
    await tick()
    expect(FakeWebSocket.instances.map(s => s.url)).toEqual([dsh])
    const primary = FakeWebSocket.instances[0]!
    await handshake(primary)
    expect(panel.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      state: 'connected', hosts: expect.objectContaining({ mcp: 'reconnecting', mcpFailure: 'unavailable' }),
    }))
    online = true
    panel.onMessage.emit({ type: 'mcp.retry' })
    panel.onMessage.emit({ type: 'mcp.retry' })
    await tick()
    const first = FakeWebSocket.instances[1]!
    await handshake(first)
    panel.onMessage.emit({ type: 'mcp.retry' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.instances.map(s => s.url)).toEqual([dsh, mcp])
    online = false
    first.close(1001)
    await vi.advanceTimersByTimeAsync(2000)
    expect(FakeWebSocket.instances).toHaveLength(2)
    online = true
    await vi.advanceTimersByTimeAsync(10000)
    expect(FakeWebSocket.instances.map(s => s.url)).toEqual([dsh, mcp, mcp])
    await handshake(FakeWebSocket.instances[2]!)
    expect(primary.readyState).toBe(FakeWebSocket.OPEN)
    expect(panel.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      state: 'connected', hosts: expect.objectContaining({ mcp: 'connected', mcpFailure: undefined }),
    }))
  })

  it('rejects an unexpected MCP endpoint, preserves authentication failures and respects panel closure', async () => {
    vi.useFakeTimers()
    const mock = mockChrome({ settings: { bridgeHost: 'mcp', bridgeUrl: mcp } })
    const probe = vi.fn()
      .mockResolvedValueOnce(Response.json({ wsUrl: dsh }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ wsUrl: mcp }))
    vi.stubGlobal('fetch', probe)
    vi.stubGlobal('WebSocket', FakeWebSocket)
    await import('../src/background/index.ts')
    const panel = panelPort()
    mock.onConnect.emit(panel.port)
    for (const failure of ['invalid-host', '403', 'unavailable']) {
      await tick()
      expect(FakeWebSocket.instances).toHaveLength(0)
      expect(panel.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        state: 'reconnecting', hosts: expect.objectContaining({ failure }),
      }))
      panel.onMessage.emit({ type: 'mcp.retry' })
    }
    await tick()
    expect(FakeWebSocket.instances.map(s => s.url)).toEqual([mcp])
    const socket = FakeWebSocket.instances[0]!
    await handshake(socket)
    panel.onDisconnect.emit()
    socket.close(1001)
    await vi.advanceTimersByTimeAsync(20000)
    expect(probe).toHaveBeenCalledTimes(4)
  })

  it('never discovers Claude for DSH and retries an explicit save after a replacement', async () => {
    vi.useFakeTimers()
    const mock = mockChrome()
    let online = false
    const ports: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const port = new URL(input).port
      ports.push(port)
      return online && port === '43189' ? Response.json({ wsUrl: dsh }) : Response.json({ wsUrl: mcp })
    })
    vi.stubGlobal('WebSocket', FakeWebSocket)
    await import('../src/background/index.ts')
    const panel = panelPort()
    mock.onConnect.emit(panel.port)
    await tick()
    expect(ports).not.toContain('43190')
    expect(FakeWebSocket.instances).toHaveLength(0)
    online = true
    const save = () => panel.onMessage.emit({ type: 'settings', settings: { bridgeUrl: '', bridgeHost: 'dsh' } })
    save()
    await tick()
    await handshake(FakeWebSocket.instances[0]!)
    FakeWebSocket.instances[0]!.close(4000)
    await tick()
    save()
    await tick()
    expect(FakeWebSocket.instances.map(s => s.url)).toEqual([dsh, dsh])
  })

  it('keeps DSH and Claude independent through simultaneous calls, approvals and disconnect', async () => {
    vi.useFakeTimers()
    const mock = mockChrome({ settings: { bridgeHost: 'both', bridgeUrl: '' } })
    vi.stubGlobal('fetch', async (input: string | URL) => Response.json({ wsUrl: new URL(input).port === '43189' ? dsh : mcp }))
    vi.stubGlobal('WebSocket', FakeWebSocket)
    await import('../src/background/index.ts')
    const panel = panelPort()
    mock.onConnect.emit(panel.port)
    await tick()
    expect(FakeWebSocket.instances).toHaveLength(2)
    const a = FakeWebSocket.instances.find(s => s.url === dsh)!
    const b = FakeWebSocket.instances.find(s => s.url === mcp)!
    await handshake(a)
    await handshake(b)
    const sendA = vi.spyOn(a, 'send')
    const sendB = vi.spyOn(b, 'send')
    const call = { t: 'tool.call', id: 'same', name: 'browser_list_tabs', args: {}, expiresAt: Date.now() + 5000 }
    a.receive({ ...call, sessionId: 'dsh-client' })
    b.receive({ ...call, sessionId: 'one' })
    await tick()
    for (const spy of [sendA, sendB]) {
      expect(spy).toHaveBeenCalledOnce()
      expect(JSON.parse(String(spy.mock.calls[0]![0]))).toMatchObject({ t: 'tool.result', id: 'same', ok: true })
    }
    b.receive({ ...call, id: 'attach', sessionId: 'one', name: 'browser_attach_tab', args: { tabId: 42 } })
    await tick()
    const request = vi.mocked(panel.port.postMessage).mock.calls.map(([msg]) => msg).find(msg => msg.type === 'approval.request')
    expect(request.request.sessionId).toBe('mcp:one')
    a.close()
    await tick()
    panel.onMessage.emit({ type: 'approval.response', id: request.request.id, decision: 'allow-once' })
    await tick()
    expect(JSON.parse(String(sendB.mock.calls.at(-1)![0]))).toMatchObject({ id: 'attach', ok: true })
    expect(b.readyState).toBe(FakeWebSocket.OPEN)
    expect(panel.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      hosts: expect.objectContaining({ mcp: 'connected', targets: [{ client: 'mcp:one', tabId: 42 }] }),
    }))
    b.receive({ t: 'event', frame: { method: 'mcp.session.closed', rpcId: '1', payload: { sessionId: 'one' } } })
    await tick()
    expect(vi.mocked(panel.port.postMessage).mock.calls.at(-1)![0].hosts.targets).toEqual([])
  })
})
