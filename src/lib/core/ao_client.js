import { Buffer } from 'buffer'
import { fromBuffer, toBuffer } from '../aochat/packets'
import { generate_login_key } from '../aochat/aocrypt'
import * as server_packets from '@/lib/aochat/server_packets'
import * as client_packets from '../aochat/client_packets'
import { eventBus } from '@/lib/core/event_bus'
import { capitalizeFirstLetter, resumeUrl } from '@/lib/util'

// Close code asking the backend to keep the session for a resume
const reconnectingCloseCode = 4000
// Close codes after which a logged-in session is resumed: a dropped connection, or our own 4000
const resumableCloseCodes = [1006, reconnectingCloseCode]
// Seconds before each resume attempt; the last repeats until the resume window ends
const retryDelaysSeconds = [1, 2, 4, 8, 15, 30]
// How long a resume attempt may take to connect and be answered
const resumeAttemptMs = 10000
const keepAliveMs = 30000
const lookupTimeoutMs = 10000

// The reason a WebSocket closed, for the chat window
function closeReason(event) {
  if (event.reason) {
    return `${event.reason} (${event.code})`
  }
  return event.code === 1006 ? "connection lost" : `closed with code ${event.code}`
}

class AOClient {
  constructor() {
    // https://www.youtube.com/watch?v=jzh4zQcfB0o&ab_channel=TheNetNinja
    this.connection = null
    this.connectionStatus = "disconnected"
    this.charIdToName = new Map()
    this.nameToCharId = new Map()
    this.publicChannels = new Map()
    this.orgChannel = null
    this.charId = null
    this.packetsSent = 0
    this.packetsReceived = 0
    // Set by the backend once logged in; a lost connection is resumed with it until the window ends
    this.resumeToken = null
    this.resumeTimeoutMs = 0
    this.resumeUrl = null
    this.lostAt = null
    this.retryAttempt = 0
    this.retryTimer = null
    this.attemptTimer = null
    // True while a replayed packet is handled, so what it adds to the chat can be marked
    this.replaying = false
  }

  init = () => {
    const self = this

    client_packets.clientPacketList.forEach(function(value, key) {
      eventBus.$on("outgoing[" + key + "]", self.sendPacket)
    })

    eventBus.$on("outgoing[" + client_packets.LoginSelect.id + "]", function(packet) {
      self.charId = packet.charId
    })

    eventBus.$receivePacket(server_packets.PrivateMessage.id, function() {
      if (document.hidden || !document.hasFocus()) {
        if (!document.title.startsWith("* ")) {
          document.title = "* " + document.title
        }
      }
    })

    window.addEventListener("focus", function() {
      if (document.title.startsWith("* ")) {
        document.title = document.title.substring(2)
      }
    })

    // Back online: try the resume now instead of waiting for the next attempt
    window.addEventListener("online", self.retryNow)
  }

  // Ends the session; the backend logs the character out
  disconnect = () => {
    this.endSession(null)
  }

  // Closes the connection and stops any resume, then reports the session ended with reason
  endSession = (reason) => {
    this.stopKeepAlive()
    this.clearRetry()
    const ws = this.connection
    this.connection = null
    this.resumeToken = null
    this.lostAt = null
    if (ws) {
      ws.close(1000)
    }
    if (this.connectionStatus !== "disconnected") {
      this.changeConnectionStatus("disconnected")
      eventBus.$emit("sessionEnded", reason)
    }
  }

  startKeepAlive = () => {
    this.stopKeepAlive()
    this.waitingForPacket = false

    this.pingTimer = setInterval(() => {
      if (this.waitingForPacket) {
        console.warn("Keepalive ping timeout: no packet received.")
        this.connectionTimedOut()
        return
      }

      if (this.canSend()) {
        this.waitingForPacket = true
        this.sendPacket(new client_packets.Ping("keepalive"))
      }
    }, keepAliveMs)
  }

  stopKeepAlive = () => {
    this.waitingForPacket = false
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  // The connection seems dead: a logged-in session moves to a new one, anything else ends
  connectionTimedOut = () => {
    this.stopKeepAlive()
    if (!this.resumeToken) {
      this.endSession("no answer from the server")
      return
    }
    const ws = this.connection
    this.connection = null
    ws.close(reconnectingCloseCode, "reconnecting")
    this.reconnect()
  }

  isConnected = () => {
    // https://stackoverflow.com/a/23369370/280574
    return this.connection && this.connection.readyState === WebSocket.OPEN
  }

  // Whether packets can be sent now: connected, and not in the middle of a resume
  canSend = () => {
    return this.connectionStatus === "connected" && this.isConnected()
  }

  connect = (url, username, password) => {
    this.disconnect()
    this.packetsSent = 0
    this.packetsReceived = 0
    this.resumeUrl = resumeUrl(url)
    eventBus.$emit("sessionStarted")
    this.changeConnectionStatus("connecting")

    this.openSocket(url, { username, password }, () => {
      this.changeConnectionStatus("connected")
      this.startKeepAlive()
    })
  }

  // Opens the session's connection; only the current one's events are handled. A login needs credentials.
  openSocket = (url, credentials, onOpen) => {
    const ws = new WebSocket(url)
    ws.binaryType = "arraybuffer"
    this.connection = ws

    ws.onopen = () => {
      if (ws === this.connection) {
        onOpen(ws)
      }
    }
    ws.onmessage = (event) => {
      if (ws === this.connection) {
        this.receive(event.data, credentials)
      }
    }
    // An error is always followed by a close event, which handles it
    ws.onclose = (event) => {
      if (ws === this.connection) {
        this.connectionClosed(event)
      }
    }
    return ws
  }

  connectionClosed = (event) => {
    this.stopKeepAlive()
    this.connection = null
    if (this.resumeToken && resumableCloseCodes.includes(event.code)) {
      console.warn("Connection lost, resuming:", closeReason(event))
      this.reconnect()
    } else {
      this.endSession(closeReason(event))
    }
  }

  // Schedules the next resume attempt, or ends the session if it would come after the resume window
  reconnect = () => {
    this.clearRetry()
    if (this.lostAt === null) {
      this.lostAt = Date.now()
      this.retryAttempt = 0
      this.changeConnectionStatus("reconnecting")
      eventBus.$emit("connectionLost")
    }
    const delayMs = retryDelaysSeconds[Math.min(this.retryAttempt, retryDelaysSeconds.length - 1)] * 1000
    if (Date.now() + delayMs - this.lostAt > this.resumeTimeoutMs) {
      this.endSession("couldn't reconnect before the session expired")
      return
    }
    this.retryAttempt++
    this.retryTimer = setTimeout(this.attemptResume, delayMs)
  }

  attemptResume = () => {
    this.clearRetry()
    const ws = this.openSocket(this.resumeUrl, null, () => {
      ws.send(JSON.stringify({ type: "resume", token: this.resumeToken }))
    })
    this.attemptTimer = setTimeout(() => {
      console.warn("Resume attempt timed out")
      this.connection = null
      ws.close(reconnectingCloseCode, "reconnecting")
      this.reconnect()
    }, resumeAttemptMs)
  }

  retryNow = () => {
    if (this.connectionStatus === "reconnecting" && this.retryTimer) {
      this.attemptResume()
    }
  }

  clearRetry = () => {
    clearTimeout(this.retryTimer)
    clearTimeout(this.attemptTimer)
    this.retryTimer = null
    this.attemptTimer = null
  }

  receive = (data, credentials) => {
    if (typeof data === "string") {
      this.receiveControl(data)
      return
    }
    this.receivePacket(Buffer.from(data), credentials)
  }

  // Handles one AO packet from the chat server
  receivePacket = (buffer, credentials) => {
    this.waitingForPacket = false
    this.startKeepAlive()
    this.packetsReceived++

    const [packet, ] = fromBuffer(server_packets.serverPacketList, buffer)
    console.log("Receiving: ", packet)

    if (packet.constructor.id == server_packets.LoginSeed.id) {
      if (!credentials) {
        console.error("Ignoring a login seed on a resumed connection")
        return
      }
      const result = generate_login_key(packet.seed, credentials.username, credentials.password)
      this.sendPacket(new client_packets.LoginRequest(0, credentials.username, result))
    } else if (packet.constructor.id == server_packets.CharacterName.id || packet.constructor.id == server_packets.CharacterLookup.id) {
      if (packet.charId != -1) {
        this.charIdToName.set(packet.charId, packet.name)
        this.nameToCharId.set(packet.name, packet.charId)
      }
    } else if (packet.constructor.id == server_packets.PublicChannelJoined.id) {
      this.publicChannels.set(packet.channelId, packet)

      // right shift 32 bits
      const b = Buffer.alloc(5)
      b.writeUIntBE(packet.channelId, 0, 5)
      const value = b.readUIntBE(0, 1)
      if (value == 3) {
        this.orgChannel = packet
      }
    }

    eventBus.$emit("incoming[" + packet.constructor.id + "]", packet)
  }

  // Handles a JSON message from the backend: a control message or a replayed packet. Unknown fields and types
  // are ignored.
  receiveControl = (text) => {
    let msg
    try {
      msg = JSON.parse(text)
    } catch (e) {
      console.error("Malformed control message from the backend", e)
      this.endSession("the backend sent a malformed message")
      return
    }

    if (msg.type === "session") {
      if (typeof msg.token !== "string" || !msg.token || !(msg.resume_timeout_seconds > 0)) {
        console.error("Session message without a token or resume timeout; this session can't be resumed")
        return
      }
      this.resumeToken = msg.token
      this.resumeTimeoutMs = msg.resume_timeout_seconds * 1000
    } else if (msg.type === "resumed") {
      this.clearRetry()
      this.lostAt = null
      this.changeConnectionStatus("connected")
      this.startKeepAlive()
      eventBus.$emit("connectionResumed", { replayed: msg.replayed, dropped: msg.dropped })
    } else if (msg.type === "replay") {
      if (typeof msg.packet !== "string") {
        console.error("Replay message without a packet")
        this.endSession("the backend sent a malformed message")
        return
      }
      this.replaying = true
      try {
        this.receivePacket(Buffer.from(msg.packet, "base64"), null)
      } finally {
        this.replaying = false
      }
    } else {
      console.warn("Ignoring a control message of unknown type", msg.type)
    }
  }

  changeConnectionStatus = (newConnectionStatus) => {
    const oldConnectionStatus = this.connectionStatus
    this.connectionStatus = newConnectionStatus
    eventBus.$emit("connectionStatusChanged", oldConnectionStatus, newConnectionStatus)
  }

  sendPacket = (packet) => {
    if (!this.canSend()) {
      console.error("Not connected, not sending", packet)
      eventBus.$emit("chatMessage", "Not connected, message not sent.")
      return
    }
    console.log("Sending: ", packet)
    this.packetsSent++
    const buf = toBuffer(packet)
    this.connection.send(buf)
  }

  getCharacterName = (charId) => {
    return this.charIdToName.get(charId) || charId
  }

  getChannelName = (channelId) => {
    const channel = this.publicChannels.get(channelId)

    if (channel) {
      return channel.name
    } else {
      return channelId
    }
  }

  // The character id for a name, or null if there's no such character. Rejects if the chat server can't be asked
  // or doesn't answer in time.
  getCharacterId = (name) => {
    let intTest = Number(name)
    if (intTest && Number.isInteger(intTest)) {
      return Promise.resolve(intTest)
    }

    name = capitalizeFirstLetter(name)

    const charId = this.nameToCharId.get(name)
    if (charId) {
      return Promise.resolve(charId)
    }
    if (!this.canSend()) {
      return Promise.reject(new Error(`Not connected, couldn't look up ${name}.`))
    }
    return new Promise(function(resolve, reject) {
      const eventTypes = ["incoming[" + server_packets.CharacterName.id + "]", "incoming[" + server_packets.CharacterLookup.id + "]"]
      const timer = setTimeout(function() {
        eventBus.$off(eventTypes, func)
        reject(new Error(`Couldn't look up ${name}: the chat server didn't answer.`))
      }, lookupTimeoutMs)
      const func = function(packet) {
        if (packet.name == name) {
          clearTimeout(timer)
          eventBus.$off(eventTypes, func)
          if (packet.charId == -1) {
            resolve(null)
          } else {
            resolve(packet.charId)
          }
        }
      }
      eventBus.$on(eventTypes, func)
      eventBus.$sendPacket(new client_packets.CharacterLookup(name))
    });
  }

  getOrgChannel = () => {
    return this.orgChannel
  }

  getCharId = () => {
    return this.charId
  }
}

export const aoClient = new AOClient()
aoClient.init()
