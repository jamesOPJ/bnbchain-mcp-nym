import logger from "@/utils/logger"
import { armBypassGuard, startBootstrapWatch } from "./guard"
import { writeSessionReport } from "./report"
import { routedFetch, startTunnelInBackground } from "./tunnel"

let active = false

export const isMixnetActive = () => active

// App code routes its own HTTP through this; the tunnel keeps the original fetch for joining the mixnet.
export const appFetch: typeof fetch = (input, init) => (active ? routedFetch(input, init) : fetch(input, init))

// The first request to a host over the mixnet takes 7-15 s, longer than viem's 10 s default.
export const appHttpTimeoutMs = () => (active ? 45_000 : undefined)

// stdout carries the MCP stdio protocol; the Nym libraries log with console.log, so keep them off it.
const keepStdoutForMcp = () => {
  console.log = (...args: unknown[]) => console.error(...args)
  console.info = (...args: unknown[]) => console.error(...args)
  console.debug = (...args: unknown[]) => console.error(...args)
}

// Returns at once so the MCP client gets its handshake while the tunnel (20-30 s) comes up;
// requests made through appFetch wait for the tunnel and are refused if it never does.
export const startMixnet = () => {
  keepStdoutForMcp()
  startBootstrapWatch()
  active = true
  const ready = startTunnelInBackground()
  ready.then(armBypassGuard, armBypassGuard)
  // The MCP client ends a stdio session by closing stdin; that is when the report is written.
  process.stdin.on("end", () => logger.info(`routing report: ${writeSessionReport()}`))
  logger.info("outbound HTTP goes through the Nym mixnet only; direct sockets are blocked once the tunnel is up")
  return ready
}
