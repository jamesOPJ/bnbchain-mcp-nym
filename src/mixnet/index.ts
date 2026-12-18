import logger from "@/utils/logger"
import { armBypassGuard, startBootstrapWatch } from "./guard"
import { writeSessionReport } from "./report"
import { routedFetch, startTunnel } from "./tunnel"

// stdout carries the MCP stdio protocol; the Nym libraries log with console.log, so keep them off it.
const keepStdoutForMcp = () => {
  console.log = (...args: unknown[]) => console.error(...args)
  console.info = (...args: unknown[]) => console.error(...args)
  console.debug = (...args: unknown[]) => console.error(...args)
}

export const startMixnet = async () => {
  keepStdoutForMcp()
  startBootstrapWatch()
  await startTunnel()
  globalThis.fetch = routedFetch
  armBypassGuard()
  // The MCP client ends a stdio session by closing stdin; that is when the report is written.
  process.stdin.on("end", () => logger.info(`routing report: ${writeSessionReport()}`))
  logger.info("all outbound HTTP now goes through the Nym mixnet; direct sockets are blocked")
}
