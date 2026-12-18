import { type IncomingMessage, type ServerResponse, createServer } from "node:http"

import logger from "@/utils/logger"
import { recordFlow } from "./flows"
import { armBypassGuard, startBootstrapWatch } from "./guard"
import { routedFetch, setRequestTimeout, startTunnelInBackground } from "./tunnel"

// The agent's own model traffic (for example Claude Code to api.anthropic.com) is sent here
// with ANTHROPIC_BASE_URL and forwarded through the same mixnet tunnel. Credentials pass through
// in memory only; headers are never logged.
const UPSTREAM = process.env.BNBMIX_MODEL_UPSTREAM || "https://api.anthropic.com"
const PORT = Number(process.env.BNBMIX_MODEL_PROXY_PORT || 8645)
// HTTPS_PROXY for everything else the agent tries to reach: refused and logged (host:port only).
const BLOCK_PORT = PORT + 1
const HOP_BY_HOP = new Set(["host", "connection", "content-length", "transfer-encoding", "accept-encoding", "keep-alive", "upgrade"])
const STRIP_FROM_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection"])

const readBody = (req: IncomingMessage) =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })

const forward = async (req: IncomingMessage, res: ServerResponse) => {
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k) && typeof v === "string") headers[k] = v
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req)
  const started = performance.now()
  const upstream = await routedFetch(`${UPSTREAM}${req.url}`, { method: req.method, headers, body })
  // Method, path and status only: never headers or bodies (they carry the credentials and prompts).
  logger.info(`model proxy ${req.method} ${req.url?.split("?")[0]} -> ${upstream.status} in ${Math.round(performance.now() - started)} ms via mixnet`)
  const out: Record<string, string> = {}
  upstream.headers.forEach((v, k) => {
    if (!STRIP_FROM_RESPONSE.has(k)) out[k] = v
  })
  const payload = Buffer.from(await upstream.arrayBuffer())
  res.writeHead(upstream.status, out)
  res.end(payload)
}

export const startModelProxy = () => {
  setRequestTimeout(180_000)
  startTunnelInBackground({ beforeConnect: startBootstrapWatch, afterConnect: armBypassGuard })
  createServer((req, res) => {
    forward(req, res).catch((error) => {
      // Fail closed: the request is refused, never retried over clearnet.
      recordFlow({ host: new URL(UPSTREAM).host, route: "mixnet", ok: false, note: "model proxy error" })
      logger.error(`model proxy refused ${req.method} ${req.url}: ${(error as Error).message}`)
      res.writeHead(502, { "content-type": "application/json" })
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: `mixnet unavailable: ${(error as Error).message}` } }))
    })
  }).listen(PORT, "127.0.0.1", () => logger.info(`model proxy on http://127.0.0.1:${PORT} -> ${UPSTREAM} via the Nym mixnet`))

  // mixFetch carries HTTP requests, not raw TCP, so CONNECT tunnels cannot be routed: they are refused.
  const blocker = createServer((req, res) => {
    recordFlow({ host: req.headers.host || "unknown", route: "clearnet-blocked", note: "agent request outside the model API, refused" })
    logger.info(`blocked agent request: plain ${req.method} ${req.headers.host}`)
    res.writeHead(403)
    res.end()
  })
  blocker.on("connect", (req: IncomingMessage, socket) => {
    recordFlow({ host: req.url || "unknown", route: "clearnet-blocked", note: "agent request outside the model API, refused" })
    logger.info(`blocked agent request: CONNECT ${req.url}`)
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n")
  })
  blocker.listen(BLOCK_PORT, "127.0.0.1", () => logger.info(`blocking proxy on http://127.0.0.1:${BLOCK_PORT} (set as HTTPS_PROXY)`))
}
