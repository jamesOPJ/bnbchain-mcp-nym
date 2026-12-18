import diagnosticsChannel from "node:diagnostics_channel"
import net from "node:net"

import { recordFlow } from "./flows"

type Phase = "off" | "bootstrap" | "armed"

// Joining the mixnet itself needs direct connections (directory lookup, entry gateway).
// Hosts contacted while a tunnel is being built are the declared clearnet exceptions; once the
// guard is armed, every other direct connection is refused before DNS and before the handshake.
let phase: Phase = "off"
const tunnelHosts = new Set<string>()
const tunnelIps = new Set<string>()

const learn = (host: string | undefined, ip: string | undefined) => {
  if (host && !tunnelHosts.has(host)) {
    tunnelHosts.add(host)
    recordFlow({ host, route: "clearnet-allowed", note: "Nym bootstrap (directory or entry gateway)" })
  }
  if (ip) tunnelIps.add(ip)
}

const isAllowed = (host: string) => tunnelHosts.has(host) || tunnelIps.has(host)

// socket.connect() is called as (options[, cb]), (port[, host][, cb]), (path[, cb]) or, from
// net.connect/tls.connect, with an already normalized [options, cb] array.
const targetOf = (args: unknown[]): { host?: string; ipc?: boolean } => {
  const [first, second] = args
  if (Array.isArray(first)) return targetOf(first)
  if (first && typeof first === "object") {
    const o = first as { host?: string; path?: string }
    return o.path ? { ipc: true } : { host: o.host || "localhost" }
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return { ipc: true }
  return { host: typeof second === "string" ? second : "localhost" }
}

const originalConnect = net.Socket.prototype.connect

const guardedConnect = function (this: net.Socket, ...args: unknown[]) {
  const { host, ipc } = targetOf(args)
  if (!ipc && host) {
    if (phase === "bootstrap") learn(host, net.isIP(host) ? host : undefined)
    else if (phase === "armed" && !isAllowed(host)) {
      recordFlow({ host, route: "clearnet-blocked", note: "refused by bypass guard before DNS and before the handshake" })
      process.nextTick(() => this.destroy(new Error(`bypass guard: direct connection to ${host} blocked`)))
      return this
    }
  }
  return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args)
} as typeof net.Socket.prototype.connect

// Second line of defence: a socket opened some other way is still seen here once it resolves or
// connects; it is recorded and destroyed.
const onSocket = (message: unknown) => {
  const { socket } = message as { socket: net.Socket }
  let decided = false
  const decide = (host: string | undefined, ip: string | undefined) => {
    if (decided) return
    decided = true
    if (phase === "bootstrap") return learn(host, ip)
    if ((host && isAllowed(host)) || (ip && tunnelIps.has(ip))) {
      if (ip) tunnelIps.add(ip)
      return
    }
    const target = host || ip || "unknown"
    recordFlow({ host: target, route: "clearnet-blocked", note: "socket destroyed by bypass guard (second line)" })
    socket.destroy(new Error(`bypass guard: direct connection to ${target} blocked`))
  }
  socket.once("lookup", (_error: Error | null, address: string, _family: unknown, host: string) => decide(host, address))
  socket.once("connect", () => decide(undefined, socket.remoteAddress))
}

// Called before every tunnel is built (first start and each reconnect): the new entry gateway is learned.
export const startBootstrapWatch = () => {
  if (phase === "off") {
    net.Socket.prototype.connect = guardedConnect
    diagnosticsChannel.subscribe("net.client.socket", onSocket)
  }
  phase = "bootstrap"
}

export const armBypassGuard = () => {
  phase = "armed"
}

export const getTunnelHosts = (): readonly string[] => [...tunnelHosts]
