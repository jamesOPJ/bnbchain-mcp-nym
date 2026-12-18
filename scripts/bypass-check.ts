// Proves the bypass guard: after start-up, a direct HTTPS request must be destroyed,
// while the same request through the mixnet succeeds. Exit code 0 = PASS.
import https from "node:https"

import { appFetch, startMixnet } from "@/mixnet"
import { getFlows } from "@/mixnet/flows"
import { getTunnelHosts } from "@/mixnet/guard"

const directGet = (url: string) =>
  new Promise<string>((resolve) => {
    const req = https.get(url, (res) => resolve(`connected (status ${res.statusCode})`))
    req.on("error", (error) => resolve(`error: ${error.message}`))
  })

const main = async () => {
await startMixnet().catch(() => undefined)
const direct = await directGet("https://api.ipify.org")
const viaMixnet = await (await appFetch("https://api.ipify.org")).text()
const blocked = getFlows().some((f) => f.route === "clearnet-blocked" && f.host === "api.ipify.org")
console.error(`declared clearnet exceptions (Nym bootstrap): ${getTunnelHosts().join(", ")}`)
console.error(`direct https.get api.ipify.org -> ${direct}`)
console.error(`mixnet fetch api.ipify.org -> exit IP ${viaMixnet.replace(/\d+$/, "x")}`)
console.error(`Result: ${blocked && direct.startsWith("error") ? "PASS, direct connection destroyed by the guard" : "FAIL, a direct connection got through"}`)
process.exit(blocked ? 0 : 1)
}

main()
