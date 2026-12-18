// Builds the routing report the Nym track asks for:
// flow list with routes, source IP with/without the mixnet, bypass check, latency for real flows.
// Direct (clearnet) requests happen only here, before the tunnel starts, as the measurement baseline.
import { mkdirSync, writeFileSync } from "node:fs"
import https from "node:https"
import { join } from "node:path"

import { appFetch, startMixnet } from "@/mixnet"
import { getFlows } from "@/mixnet/flows"
import { getTunnelHosts } from "@/mixnet/guard"

const SAMPLES = Number(process.env.SAMPLES || 5)
const OUT_DIR = process.env.REPORT_OUT || "reports"

const rpc = (method: string, params: unknown[] = []) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
})

// Real flows the MCP server makes when an agent uses it.
const FLOWS = [
  { name: "BSC testnet RPC eth_blockNumber", url: "https://data-seed-prebsc-1-s1.binance.org:8545", init: rpc("eth_blockNumber") },
  { name: "BSC mainnet RPC eth_blockNumber", url: "https://bsc-dataseed.binance.org", init: rpc("eth_blockNumber") },
  {
    name: "BSC mainnet Chainlink BNB/USD latestRoundData",
    url: "https://bsc-dataseed.binance.org",
    init: rpc("eth_call", [{ to: "0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE", data: "0xfeaf968c" }, "latest"])
  },
  { name: "DappBay API dapp search", url: "https://dappbay.bnbchain.org/api/v1/dapps?keyword=pancake&pageSize=1", init: {} }
]
const ECHO_URL = "https://api.ipify.org"
// A second echo service that also says who owns the address (network and country).
const OWNER_URL = "https://ipinfo.io/json"

const ownerOf = async (doFetch: typeof fetch) => {
  try {
    const j = (await (await doFetch(OWNER_URL, { headers: { accept: "application/json" } })).json()) as { org?: string; country?: string }
    return `${j.org || "unknown network"}, ${j.country || "??"}`
  } catch {
    return "lookup failed"
  }
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

const timeRequests = async (doFetch: typeof fetch, url: string, init: RequestInit) => {
  const ms: number[] = []
  let failures = 0
  for (let i = 0; i < SAMPLES; i++) {
    const started = performance.now()
    try {
      const res = await doFetch(url, init)
      await res.text()
      if (!res.ok) failures++
    } catch {
      failures++
    }
    ms.push(Math.round(performance.now() - started))
  }
  return { first: ms[0], warmMedian: median(ms.slice(1)), failures }
}

const directGet = (url: string) =>
  new Promise<string>((resolve) => {
    https.get(url, (res) => resolve(`connected (status ${res.statusCode})`)).on("error", (e) => resolve(`error: ${e.message}`))
  })

const mask = (ip: string) => ip.replace(/\.\d+$/, ".x")
// Published reports withhold the machine's own address; the comparison result is still shown.
const showDirectIp = (ip: string) => (process.env.REPORT_WITHHOLD_DIRECT_IP ? "withheld (the machine running this report)" : mask(ip))

const main = async () => {
  const directFetch = globalThis.fetch
  const directIp = (await (await directFetch(ECHO_URL)).text()).trim()
  const directOwner = await ownerOf(directFetch)
  const direct = []
  for (const f of FLOWS) direct.push(await timeRequests(directFetch, f.url, f.init))

  const tunnelStarted = performance.now()
  await startMixnet().catch(() => undefined)
  const tunnelMs = Math.round(performance.now() - tunnelStarted)
  const mixIp = (await (await appFetch(ECHO_URL)).text()).trim()
  const mixOwner = await ownerOf(appFetch)
  const mixnet = []
  for (const f of FLOWS) mixnet.push(await timeRequests(appFetch, f.url, f.init))

  const bypassAttempt = await directGet(ECHO_URL)
  const bypassBlocked = getFlows().some((f) => f.route === "clearnet-blocked" && f.host === "api.ipify.org")

  const at = new Date().toISOString()
  const lines = [
    `# Routing report — ${at}`,
    "",
    "## 1. Outbound flows and their route",
    "| Flow | Route | Why |",
    "|---|---|---|",
    "| EVM JSON-RPC (BSC, opBNB, other chains) via viem | mixnet | viem http transport uses fetchFn = mixnet fetch |",
    "| DappBay API | mixnet | client uses the mixnet fetch |",
    "| Transaction broadcast (eth_sendRawTransaction) | mixnet | same RPC path |",
    `| Nym bootstrap: ${getTunnelHosts().join(", ")} | clearnet (declared exception) | joining the mixnet needs the directory and an entry gateway; payloads to the gateway are Sphinx-encrypted |`,
    "| Greenfield storage tools | not available | the Greenfield SDK uses its own HTTP client; tools are not registered in mixnet mode |",
    "| MCP client ↔ server | local stdio pipe | no network |",
    "| Baseline measurements in this report | clearnet, before the tunnel starts | needed for the with/without comparison only |",
    "",
    "## 2. Source IP seen by an echo service",
    "| Path | IP seen by api.ipify.org | Owner seen by ipinfo.io |",
    "|---|---|---|",
    `| Direct | ${showDirectIp(directIp)} | ${process.env.REPORT_WITHHOLD_DIRECT_IP ? "withheld" : directOwner} |`,
    `| Through the mixnet | ${mask(mixIp)} | ${mixOwner} |`,
    `| Different? | ${directIp !== mixIp ? "yes" : "NO"} | |`,
    "",
    "## 3. Bypass check",
    `After start-up a direct HTTPS request was attempted: ${bypassAttempt}.`,
    `Result: ${bypassBlocked ? "PASS, the direct connection was destroyed by the guard" : "FAIL, a direct connection got through"}.`,
    "",
    `## 4. Latency (${SAMPLES} requests each; tunnel set-up took ${tunnelMs} ms)`,
    "| Flow | Direct first / warm median (ms) | Mixnet first / warm median (ms) | Mixnet failures |",
    "|---|---|---|---|",
    ...FLOWS.map((f, i) => `| ${f.name} | ${direct[i].first} / ${direct[i].warmMedian} | ${mixnet[i].first} / ${mixnet[i].warmMedian} | ${mixnet[i].failures}/${SAMPLES} |`)
  ]
  mkdirSync(OUT_DIR, { recursive: true })
  const file = join(OUT_DIR, `routing-report-${at.replace(/[:.]/g, "-")}.md`)
  writeFileSync(file, `${lines.join("\n")}\n`)
  console.error(lines.join("\n"))
  console.error(`\nwritten: ${file}`)
  process.exit(bypassBlocked && directIp !== mixIp ? 0 : 1)
}

main()
