import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { mcpToolRes } from "@/utils/helper"
import { getFlows } from "./flows"
import { getTunnelHosts } from "./guard"
import { writeSessionReport } from "./report"
import { getTunnelStatus } from "./tunnel"

const summarizeFlows = () => {
  const byHost = new Map<string, { route: string; requests: number; ms: number[] }>()
  for (const flow of getFlows()) {
    const key = `${flow.route} ${flow.host}`
    const entry = byHost.get(key) ?? { route: flow.route, requests: 0, ms: [] }
    entry.requests++
    if (flow.ms !== undefined) entry.ms.push(flow.ms)
    byHost.set(key, entry)
  }
  return [...byHost.entries()].map(([key, e]) => ({
    host: key.slice(e.route.length + 1),
    route: e.route,
    requests: e.requests,
    medianMs: e.ms.length ? [...e.ms].sort((a, b) => a - b)[Math.floor(e.ms.length / 2)] : undefined
  }))
}

export function registerMixnetTools(server: McpServer) {
  server.tool(
    "get_mixnet_status",
    "Show whether this server's network traffic is going through the Nym mixnet: tunnel state, exit IP, every host contacted and its route, blocked direct connections, and the path of the routing report written for this session so far",
    { _: z.never().optional() },
    async () => {
      try {
        const flows = summarizeFlows()
        return mcpToolRes.success({
          tunnel: getTunnelStatus(),
          declaredClearnetExceptions: getTunnelHosts(),
          blockedDirectConnections: flows.filter((f) => f.route === "clearnet-blocked"),
          flows,
          report: writeSessionReport()
        })
      } catch (error) {
        return mcpToolRes.error(error, "reading mixnet status")
      }
    }
  )
}
