import { describe, expect, it } from 'vitest'
import {
  BRIDGE_CONFIG_PATH,
  BRIDGE_PATH,
  isClientFrame,
  isServerFrame,
  parseBridgeFrame,
} from '@yuxianglin/dsh-bridge-browser/protocol'

const CAPS = { textOnly: true, snapshotMaxChars: 32_000, maxInteractiveItems: 60 } as const

describe('bridge protocol', () => {
  it('exposes the route constants', () => {
    expect(BRIDGE_PATH).toBe('/ext/bridge')
    expect(BRIDGE_CONFIG_PATH).toBe('/ext/bridge-config')
  })

  it('parses a hello frame and rejects invalid caps', () => {
    expect(parseBridgeFrame(JSON.stringify({ t: 'hello', token: 'x', caps: CAPS }))).toEqual({
      t: 'hello',
      token: 'x',
      caps: CAPS,
    })
    expect(parseBridgeFrame(JSON.stringify({ t: 'hello', token: 'x', caps: { ...CAPS, textOnly: false } }))).toBeUndefined()
    expect(parseBridgeFrame(JSON.stringify({ t: 'hello', token: 1, caps: CAPS }))).toBeUndefined()
  })

  it('parses the optional gateway capability and rejects non-boolean values', () => {
    expect(parseBridgeFrame(JSON.stringify({ t: 'hello.ok', caps: CAPS }))).toEqual({
      t: 'hello.ok',
      caps: CAPS,
    })
    const standalone = { ...CAPS, gateway: false }
    expect(parseBridgeFrame(JSON.stringify({ t: 'hello.ok', caps: standalone }))).toEqual({
      t: 'hello.ok',
      caps: standalone,
    })
    expect(parseBridgeFrame(JSON.stringify({ t: 'hello.ok', caps: { ...CAPS, gateway: 'no' } }))).toBeUndefined()
  })

  it('parses tool.call and enforces optional group fields', () => {
    const call = { t: 'tool.call', id: '1', name: 'browser_snapshot', args: {}, expiresAt: Date.now() + 1000 }
    expect(parseBridgeFrame(JSON.stringify(call))).toMatchObject(call)
    expect(parseBridgeFrame(JSON.stringify({ ...call, sessionId: 'session-1' }))).toMatchObject({ sessionId: 'session-1' })
    expect(parseBridgeFrame(JSON.stringify({ ...call, groupSessionId: 'root' }))).toBeUndefined()
    expect(parseBridgeFrame(JSON.stringify({ ...call, groupTitle: 'Bot' }))).toBeUndefined()
    expect(parseBridgeFrame(JSON.stringify({ ...call, groupSessionId: 'root', sessionId: 'session-1' }))).toMatchObject({
      sessionId: 'session-1',
      groupSessionId: 'root',
    })
  })

  it('parses tool.result successes and failures', () => {
    expect(parseBridgeFrame(JSON.stringify({ t: 'tool.result', id: '1', ok: true, result: { text: 'hello' } }))).toEqual({
      t: 'tool.result',
      id: '1',
      ok: true,
      result: { text: 'hello' },
    })
    expect(parseBridgeFrame(JSON.stringify({
      t: 'tool.result',
      id: '1',
      ok: false,
      error: { code: 'action-failed', message: 'nope' },
    }))).toMatchObject({ ok: false, error: { code: 'action-failed', message: 'nope' } })
    expect(parseBridgeFrame(JSON.stringify({ t: 'tool.result', id: '1', ok: false, error: {} }))).toBeUndefined()
  })

  it('parses rpc and respond frames', () => {
    expect(parseBridgeFrame(JSON.stringify({ t: 'rpc', id: 'r1', method: 'session.list', payload: {} }))).toEqual({
      t: 'rpc',
      id: 'r1',
      method: 'session.list',
      payload: {},
    })
    expect(parseBridgeFrame(JSON.stringify({
      t: 'respond',
      id: 's1',
      rpcId: 'e1',
      result: { ok: true, value: 1 },
    }))).toMatchObject({ t: 'respond', id: 's1', rpcId: 'e1' })
    expect(parseBridgeFrame(JSON.stringify({ t: 'respond', id: 's1', rpcId: 'e1', result: { ok: false } }))).toBeUndefined()
  })

  it('rejects malformed input', () => {
    expect(parseBridgeFrame('not json')).toBeUndefined()
    expect(parseBridgeFrame('[]')).toBeUndefined()
    expect(parseBridgeFrame('{}')).toBeUndefined()
    expect(parseBridgeFrame(JSON.stringify({ t: 'unknown' }))).toBeUndefined()
  })

  it('narrows server and client frames', () => {
    const hello = parseBridgeFrame(JSON.stringify({ t: 'hello', token: '', caps: CAPS }))
    const helloOk = parseBridgeFrame(JSON.stringify({ t: 'hello.ok', caps: CAPS }))
    expect(hello !== undefined && isClientFrame(hello)).toBe(true)
    expect(hello !== undefined && isServerFrame(hello)).toBe(false)
    expect(helloOk !== undefined && isServerFrame(helloOk)).toBe(true)
    expect(helloOk !== undefined && isClientFrame(helloOk)).toBe(false)
  })
})
