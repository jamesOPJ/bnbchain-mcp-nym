// Demo site: keeps one Nym-routed MCP server running (read-only, no wallet key) and lets
// visitors send a real BSC testnet query through it. Binds to 127.0.0.1; a tunnel publishes it.
import { readFileSync, readdirSync } from "node:fs"
import { createServer } from "node:http"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, "..")
const PORT = Number(process.env.PORT || 5057)
const TRY_MIN_INTERVAL_MS = 8000
const sdk = join(repo, "node_modules/@modelcontextprotocol/sdk/dist/esm/client")
const { Client } = await import(join(sdk, "index.js"))
const { StdioClientTransport } = await import(join(sdk, "stdio.js"))

let client
let connecting
const log = (...a) => console.error(new Date().toISOString(), ...a)

const connect = async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(repo, "node_modules/tsx/dist/cli.mjs"), join(repo, "src/index.ts")],
    cwd: repo,
    // The demo probes its exit every 2 minutes so a dying exit is replaced before a visitor finds it.
    env: { PATH: process.env.PATH, LOG_LEVEL: "INFO", BNBMIX_HEALTH_INTERVAL_MS: "120000" },
    stderr: "pipe"
  })
  transport.stderr?.on("data", (d) => {
    for (const line of d.toString().split("\n")) if (/tunnel|bypass|unavailable/i.test(line)) log("[mcp]", line.slice(0, 200))
  })
  const c = new Client({ name: "demo-site", version: "1.0.0" })
  transport.onclose = () => {
    log("MCP server exited; reconnecting in 10 s")
    client = undefined
    setTimeout(ensureClient, 10_000)
  }
  await c.connect(transport)
  client = c
  log("MCP server connected")
}

const ensureClient = () => {
  if (client || connecting) return connecting
  connecting = connect().catch((e) => log("connect failed", e.message)).finally(() => { connecting = undefined })
  return connecting
}

const callJson = async (name, args, timeout = 120_000) => {
  await ensureClient()
  if (!client) throw new Error("MCP server not connected yet")
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout })
  const text = r.content?.[0]?.text || "{}"
  if (r.isError) throw new Error(text.slice(0, 300))
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(text.slice(0, 300))
  }
}

let statusCache = { at: 0, body: null }
const getStatus = async () => {
  if (Date.now() - statusCache.at < 5000 && statusCache.body) return statusCache.body
  const s = await callJson("get_mixnet_status", {}, 30_000)
  const body = {
    tunnel: s.tunnel,
    declaredClearnetExceptions: s.declaredClearnetExceptions,
    blockedDirectConnections: s.blockedDirectConnections.length,
    flows: s.flows
  }
  statusCache = { at: Date.now(), body }
  return body
}

let lastTry = 0
let tryInFlight = false
let consecutiveFailures = 0
const MAX_CONSECUTIVE_FAILURES = 2
const tryQuery = async () => {
  const wait = lastTry + TRY_MIN_INTERVAL_MS - Date.now()
  if (tryInFlight || wait > 0) return { status: 429, body: { error: "busy", retryAfterMs: Math.max(wait, 2000) } }
  tryInFlight = true
  lastTry = Date.now()
  const started = performance.now()
  try {
    let r
    try {
      r = await callJson("get_chain_info", { network: "bsc-testnet" })
      consecutiveFailures = 0
    } catch (error) {
      statusCache.at = 0
      // A long-running tunnel can lose its exit; start a fresh MCP server (and tunnel) after repeated failures.
      if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && client) {
        log(`${consecutiveFailures} failed queries in a row; restarting the MCP server for a fresh tunnel`)
        consecutiveFailures = 0
        client.close().catch(() => undefined)
      }
      return { status: 502, body: { error: "The Nym exit did not answer in time. The server is switching to a fresh exit; try again in about a minute.", detail: String(error.message || error).slice(0, 160) } }
    }
    const ms = Math.round(performance.now() - started)
    statusCache.at = 0
    const s = await getStatus()
    return { status: 200, body: { chainId: r.chainId, blockNumber: r.blockNumber, ms, exitIp: s.tunnel.exitIp } }
  } finally {
    tryInFlight = false
  }
}

// Minimal Markdown for the routing report: headings, tables, paragraphs.
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])
const renderReport = (md) => {
  const out = []
  let table = []
  const flush = () => {
    if (!table.length) return
    const rows = table.filter((r) => !/^\|\s*-/.test(r)).map((r) => r.slice(1, -1).split("|").map((c) => esc(c.trim())))
    out.push(`<div class="wrap"><table><thead><tr>${rows[0].map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows.slice(1).map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`)
    table = []
  }
  for (const line of md.split("\n")) {
    if (line.startsWith("|")) { table.push(line.trim()); continue }
    flush()
    if (line.startsWith("## ")) out.push(`<h3>${esc(line.slice(3))}</h3>`)
    else if (line.startsWith("# ")) out.push(`<p class="muted">${esc(line.slice(2))}</p>`)
    else if (line.trim()) out.push(`<p>${esc(line)}</p>`)
  }
  flush()
  return out.join("\n")
}
const latestReport = () => {
  const dir = join(here, "reports")
  const files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort()
  return files.length ? renderReport(readFileSync(join(dir, files.at(-1)), "utf8")) : "<p>No report yet.</p>"
}

const send = (res, status, body, type = "application/json") => {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" })
  res.end(type === "application/json" ? JSON.stringify(body) : body)
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x")
    if (req.method === "GET" && url.pathname === "/") {
      const html = readFileSync(join(here, "index.html"), "utf8").replace("<!--REPORT-->", latestReport())
      return send(res, 200, html, "text/html; charset=utf-8")
    }
    if (req.method === "GET" && url.pathname === "/api/status") return send(res, 200, await getStatus())
    if (req.method === "POST" && url.pathname === "/api/try") {
      const r = await tryQuery()
      return send(res, r.status, r.body)
    }
    send(res, 404, "Not found", "text/plain; charset=utf-8")
  } catch (e) {
    send(res, 503, { error: String(e.message || e).slice(0, 200) })
  }
}).listen(PORT, "127.0.0.1", () => log(`demo site on http://127.0.0.1:${PORT}`))

// Last line of defence: if the tunnel has not been ready for 4 minutes, start a fresh MCP server.
let notReadySince = 0
setInterval(async () => {
  try {
    statusCache.at = 0
    const s = await getStatus()
    if (s.tunnel.state === "ready") notReadySince = 0
    else if (!notReadySince) notReadySince = Date.now()
    else if (Date.now() - notReadySince > 240_000 && client) {
      log(`tunnel not ready for ${Math.round((Date.now() - notReadySince) / 1000)} s; restarting the MCP server`)
      notReadySince = 0
      client.close().catch(() => undefined)
    }
  } catch (e) {
    log("watchdog status failed", e.message)
  }
}, 60_000).unref()

ensureClient()
