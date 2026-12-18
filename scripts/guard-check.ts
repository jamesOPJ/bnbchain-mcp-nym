// Proves the bypass guard on the paths that matter, including after a tunnel is replaced:
//  1. hostname: a direct HTTPS request is destroyed
//  2. IP literal: a direct TCP connect is destroyed before the handshake (a local listener must see 0 connections)
//  3. after replaceTunnel(): the new tunnel works and direct requests are still destroyed
// Exit code 0 = all PASS.
import https from "node:https"
import net from "node:net"

import { appFetch, startMixnet } from "@/mixnet"
import { getTunnelStatus, replaceTunnel } from "@/mixnet/tunnel"

const directGet = (url: string) =>
  new Promise<string>((resolve) => {
    https.get(url, (res) => resolve(`connected (status ${res.statusCode})`)).on("error", (e) => resolve(`error: ${e.message}`))
  })

const ipLiteralConnect = async () => {
  let accepted = 0
  const server = net.createServer((s) => { accepted++; s.destroy() })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const port = (server.address() as net.AddressInfo).port
  const outcome = await new Promise<string>((resolve) => {
    const c = net.connect(port, "127.0.0.1")
    c.on("connect", () => resolve("connected"))
    c.on("error", (e) => resolve(`error: ${e.message}`))
    c.on("close", () => resolve("closed"))
  })
  await new Promise((r) => setTimeout(r, 300))
  server.close()
  return { outcome, accepted }
}

const results: [string, boolean, string][] = []
const check = (name: string, ok: boolean, detail: string) => { results.push([name, ok, detail]); console.error(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail}`) }

const main = async () => {
  await startMixnet()
  const host1 = await directGet("https://api.ipify.org")
  check("hostname bypass blocked", host1.startsWith("error: bypass guard"), host1)
  const ip1 = await ipLiteralConnect()
  check("IP-literal bypass blocked before handshake", ip1.accepted === 0 && ip1.outcome !== "connected", `${ip1.outcome}; listener accepted ${ip1.accepted}`)
  const before = getTunnelStatus()
  await replaceTunnel("guard-check")
  const after = getTunnelStatus()
  const exit2 = await (await appFetch("https://api.ipify.org")).text()
  check("new tunnel after replaceTunnel works", after.state === "ready" && after.reconnects === before.reconnects + 1, `exit ${before.exitIp?.replace(/\.\d+$/, ".x")} -> ${exit2.trim().replace(/\.\d+$/, ".x")}, reconnects ${after.reconnects}`)
  const host2 = await directGet("https://api.ipify.org")
  check("hostname bypass still blocked after reconnect", host2.startsWith("error: bypass guard"), host2)
  const ip2 = await ipLiteralConnect()
  check("IP-literal bypass still blocked after reconnect", ip2.accepted === 0, `${ip2.outcome}; listener accepted ${ip2.accepted}`)
  const pass = results.every((r) => r[1])
  console.error(`Result: ${pass ? "PASS" : "FAIL"} (${results.filter((r) => r[1]).length}/${results.length})`)
  process.exit(pass ? 0 : 1)
}

main()
