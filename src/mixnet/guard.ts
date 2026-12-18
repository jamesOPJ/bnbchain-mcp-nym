import diagnosticsChannel from "node:diagnostics_channel"
import type { Socket } from "node:net"

import { recordFlow } from "./flows"

type Phase = "off" | "bootstrap" | "armed"

// Joining the mixnet itself needs direct connections (directory lookup, entry gateway).
// Hosts contacted while the tunnel boots are the declared clearnet exceptions; once the
// guard is armed, every other direct socket is a bypass and is destroyed.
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

const enforce = (socket: Socket, host: string | undefined, ip: string | undefined) => {
  if ((host && tunnelHosts.has(host)) || (ip && tunnelIps.has(ip))) {
    if (ip) tunnelIps.add(ip)
    return
  }
  const target = host || ip || "unknown"
  recordFlow({ host: target, route: "clearnet-blocked", note: "socket destroyed by bypass guard" })
  socket.destroy(new Error(`bypass guard: direct connection to ${target} blocked`))
}

// The socket's destination is only known after DNS lookup (or at connect for IP literals),
// so the decision is taken there, before the TCP handshake when a lookup happens.
const onSocket = (message: unknown) => {
  const { socket } = message as { socket: Socket }
  let decided = false
  const decide = (host: string | undefined, ip: string | undefined) => {
    if (decided) return
    decided = true
    if (phase === "bootstrap") learn(host, ip)
    else enforce(socket, host, ip)
  }
  socket.once("lookup", (_error: Error | null, address: string, _family: unknown, host: string) => decide(host, address))
  socket.once("connect", () => decide(undefined, socket.remoteAddress))
}

export const startBootstrapWatch = () => {
  if (phase !== "off") return
  phase = "bootstrap"
  diagnosticsChannel.subscribe("net.client.socket", onSocket)
}

export const armBypassGuard = () => {
  phase = "armed"
}

export const getTunnelHosts = (): readonly string[] => [...tunnelHosts]
