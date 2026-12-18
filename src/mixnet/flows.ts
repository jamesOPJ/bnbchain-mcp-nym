import { appendFileSync } from "node:fs"

export type Route = "mixnet" | "clearnet-blocked" | "clearnet-allowed"

export interface Flow {
  at: string
  host: string
  route: Route
  ms?: number
  ok?: boolean
  note?: string
}

const flows: Flow[] = []
// Optional live log (one JSON line per flow) so a second terminal can watch routes as they happen.
const LIVE_LOG = process.env.BNBMIX_FLOW_LOG
const SOURCE = process.env.BNBMIX_FLOW_SOURCE || "mcp-server"

export const recordFlow = (flow: Omit<Flow, "at">) => {
  const entry = { at: new Date().toISOString(), ...flow }
  flows.push(entry)
  if (LIVE_LOG) {
    try {
      appendFileSync(LIVE_LOG, `${JSON.stringify({ source: SOURCE, ...entry })}\n`)
    } catch {
      // the live log is a convenience; a write failure must not break a request
    }
  }
}

export const getFlows = (): readonly Flow[] => flows
