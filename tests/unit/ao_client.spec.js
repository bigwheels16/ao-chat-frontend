import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { aoClient } from '@/lib/core/ao_client'
import { eventBus } from '@/lib/core/event_bus'
import { Ping } from '@/lib/aochat/client_packets'
import { CharacterName } from '@/lib/aochat/server_packets'
import { Buffer } from 'buffer'

// Stands in for the browser's WebSocket; tests drive its events
class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances = []

  constructor(url) {
    this.url = url
    this.readyState = FakeWebSocket.CONNECTING
    this.sent = []
    this.closedWith = null
    FakeWebSocket.instances.push(this)
  }

  send(data) {
    this.sent.push(data)
  }

  close(code, reason) {
    this.closedWith = { code, reason }
    this.readyState = FakeWebSocket.CLOSED
  }

  open() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen()
  }

  receiveText(message) {
    this.onmessage({ data: JSON.stringify(message) })
  }

  receivePacket(bytes) {
    this.onmessage({ data: new Uint8Array(bytes).buffer })
  }

  drop(code = 1006, reason = '') {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose({ code, reason })
  }
}

const connectUrl = 'wss://backend.example/connect/rk5'
const last = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1]

// Records the session events the client emits
function recordEvents() {
  const events = []
  const names = ['sessionStarted', 'sessionEnded', 'connectionLost', 'connectionResumed', 'chatMessage']
  const handlers = names.map(name => {
    const handler = (...args) => events.push([name, ...args])
    eventBus.$on(name, handler)
    return [name, handler]
  })
  return { events, stop: () => handlers.forEach(([name, handler]) => eventBus.$off(name, handler)) }
}

// Connects and logs in far enough for the backend to have sent a resume token
function loggedIn(resumeTimeoutSeconds = 120) {
  aoClient.connect(connectUrl, 'user', 'pass')
  const ws = last()
  ws.open()
  ws.receivePacket([0, 5, 0, 0])
  ws.receiveText({ type: 'session', token: 'secret-token', resume_timeout_seconds: resumeTimeoutSeconds })
  return ws
}

describe('aoClient session resume', () => {
  let recorder

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    FakeWebSocket.instances = []
    recorder = recordEvents()
  })

  afterEach(() => {
    aoClient.disconnect()
    recorder.stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('resumes a dropped logged-in session on the resume URL', () => {
    const ws = loggedIn()
    ws.drop()
    expect(aoClient.connectionStatus).toBe('reconnecting')
    expect(recorder.events).toContainEqual(['connectionLost'])

    vi.advanceTimersByTime(1000)
    const resumed = last()
    expect(resumed).not.toBe(ws)
    expect(resumed.url).toBe('wss://backend.example/connect/rk5/resume')
    resumed.open()
    expect(resumed.sent).toEqual([JSON.stringify({ type: 'resume', token: 'secret-token' })])
    expect(aoClient.connectionStatus).toBe('reconnecting')

    resumed.receiveText({ type: 'resumed', replayed: 4, dropped: 1, later: 'ignored' })
    expect(aoClient.connectionStatus).toBe('connected')
    expect(recorder.events).toContainEqual(['connectionResumed', { replayed: 4, dropped: 1 }])
    expect(recorder.events.filter(([name]) => name === 'sessionEnded')).toEqual([])
  })

  it('ends a session that drops before login', () => {
    aoClient.connect(connectUrl, 'user', 'pass')
    const ws = last()
    ws.open()
    ws.drop()
    expect(aoClient.connectionStatus).toBe('disconnected')
    expect(recorder.events).toContainEqual(['sessionEnded', 'connection lost'])
    vi.advanceTimersByTime(60000)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('ends the session when the backend closes it', () => {
    const ws = loggedIn()
    ws.drop(1000, 'chat server closed the connection')
    expect(aoClient.connectionStatus).toBe('disconnected')
    expect(recorder.events).toContainEqual(['sessionEnded', 'chat server closed the connection (1000)'])
  })

  it('retries with backoff until the resume window ends', () => {
    loggedIn(10).drop()
    // Attempts at 1s, 3s and 7s; the next would come at 15s, after the 10s window
    for (const delay of [1000, 2000, 4000]) {
      vi.advanceTimersByTime(delay)
      last().drop()
    }
    expect(FakeWebSocket.instances).toHaveLength(4)
    expect(aoClient.connectionStatus).toBe('disconnected')
    expect(recorder.events).toContainEqual(['sessionEnded', "couldn't reconnect before the session expired"])
  })

  it('abandons a resume attempt that gets no answer', () => {
    loggedIn().drop()
    vi.advanceTimersByTime(1000)
    const attempt = last()
    vi.advanceTimersByTime(10000)
    expect(attempt.closedWith).toEqual({ code: 4000, reason: 'reconnecting' })
    vi.advanceTimersByTime(2000)
    expect(FakeWebSocket.instances).toHaveLength(3)
  })

  it('retries at once when the browser is back online', () => {
    loggedIn().drop()
    window.dispatchEvent(new Event('online'))
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('moves to a new connection when the keepalive gets no answer', () => {
    const ws = loggedIn()
    ws.sent = []
    vi.advanceTimersByTime(30000)
    expect(ws.sent).toHaveLength(1)
    vi.advanceTimersByTime(30000)
    expect(ws.closedWith).toEqual({ code: 4000, reason: 'reconnecting' })
    expect(aoClient.connectionStatus).toBe('reconnecting')
    vi.advanceTimersByTime(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('ignores events from a replaced connection', () => {
    const ws = loggedIn()
    ws.drop()
    vi.advanceTimersByTime(1000)
    last().open()
    last().receiveText({ type: 'resumed', replayed: 0, dropped: 0 })

    ws.drop(4001, 'replaced by a newer connection')
    expect(aoClient.connectionStatus).toBe('connected')
  })

  it("refuses to send while reconnecting, and says so", () => {
    loggedIn().drop()
    aoClient.sendPacket(new Ping('x'))
    expect(recorder.events).toContainEqual(['chatMessage', 'Not connected, message not sent.'])
    vi.advanceTimersByTime(1000)
    last().open()
    expect(last().sent).toHaveLength(1)
  })

  it('logout ends the session and stops retrying', () => {
    loggedIn().drop()
    aoClient.disconnect()
    expect(aoClient.connectionStatus).toBe('disconnected')
    expect(recorder.events).toContainEqual(['sessionEnded', null])
    vi.advanceTimersByTime(60000)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('closes with 1000 on logout so the backend ends the session', () => {
    const ws = loggedIn()
    aoClient.disconnect()
    expect(ws.closedWith).toEqual({ code: 1000, reason: undefined })
  })

  it('handles a replayed packet like a live one, flagged as replayed while it is handled', () => {
    // CharacterName: id 777, name "Bob"
    const bytes = [0, 20, 0, 9, 0, 0, 3, 9, 0, 3, 66, 111, 98]
    const seen = []
    const onName = packet => seen.push([packet.name, aoClient.replaying])
    eventBus.$on("incoming[" + CharacterName.id + "]", onName)
    try {
      const ws = loggedIn()
      ws.receiveText({ type: 'replay', packet: Buffer.from(bytes).toString('base64') })
      ws.receivePacket(bytes)
    } finally {
      eventBus.$off("incoming[" + CharacterName.id + "]", onName)
    }
    expect(seen).toEqual([['Bob', true], ['Bob', false]])
    expect(aoClient.replaying).toBe(false)
  })

  it('ends the session on a replay message without a packet', () => {
    loggedIn().receiveText({ type: 'replay' })
    expect(aoClient.connectionStatus).toBe('disconnected')
    expect(recorder.events).toContainEqual(['sessionEnded', 'the backend sent a malformed message'])
  })

  it('gives up on a name lookup the chat server never answers', async () => {
    loggedIn()
    const lookup = aoClient.getCharacterId('Nobodyhome')
    vi.advanceTimersByTime(10000)
    await expect(lookup).rejects.toThrow("Couldn't look up Nobodyhome: the chat server didn't answer.")
  })

  it('refuses a name lookup while reconnecting', async () => {
    loggedIn().drop()
    await expect(aoClient.getCharacterId('Someone')).rejects.toThrow("Not connected, couldn't look up Someone.")
  })
})
