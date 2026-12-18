import { randomUUID } from "node:crypto"
import { pathToFileURL } from "node:url"

// No exports map in mix-fetch, so its Request/Response converters can be imported directly.
import { toMixRequest, toResponse } from "@nymproject/mix-fetch/dist/request.js"
import type { MixFetchResponseInit } from "@nymproject/mix-tunnel"

import logger from "@/utils/logger"
import { recordFlow } from "./flows"

type TunnelModule = {
  setupMixTunnel: (opts: Record<string, unknown>) => Promise<void>
  getMixTunnel: () => Promise<{ mixFetch: (url: string, init: unknown) => Promise<MixFetchResponseInit> }>
  disconnectMixTunnel: () => Promise<void>
}
type Tunnel = Awaited<ReturnType<TunnelModule["getMixTunnel"]>>

// Overridable only so the retry and fail-closed paths can be tested with an exit that never answers.
const PROBE_URL = process.env.BNBMIX_PROBE_URL || "https://api.ipify.org"
const PROBE_TIMEOUT_MS = 20_000
const MAX_ATTEMPTS = 3
const READY_WAIT_MS = 180_000

let tunnel: Tunnel | undefined
let exitIp: string | undefined
let attemptsUsed = 0

const withTimeout = <T>(promise: Promise<T>, ms: number, what: string) =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms))
  ])

const send = async (t: Tunnel, input: string | URL | Request, init?: RequestInit) => {
  const request = await toMixRequest(input, init)
  return toResponse(await t.mixFetch(request.url, request.init)) as Response
}

// The WASM tunnel can be set up only once per module instance and never again after a disconnect,
// so each attempt imports a fresh copy of the module and joins with a new client identity.
const loadFreshTunnelModule = async (attempt: number) => {
  const entry = pathToFileURL(require.resolve("@nymproject/mix-tunnel")).href
  return (await import(`${entry}?attempt=${attempt}`)) as TunnelModule
}

const openTunnel = async (attempt: number) => {
  const mod = await loadFreshTunnelModule(attempt)
  try {
    await mod.setupMixTunnel({ iprMaxAttempts: 3, clientId: `bnbmix-${randomUUID()}` })
    const t = await mod.getMixTunnel()
    // A tunnel can report ready through an exit that never answers, so prove it with a real request.
    const probe = await withTimeout(send(t, PROBE_URL), PROBE_TIMEOUT_MS, "exit probe")
    return { t, ip: (await probe.text()).trim() }
  } catch (error) {
    await mod.disconnectMixTunnel().catch(() => undefined)
    throw error
  }
}

const connect = async () => {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    attemptsUsed = attempt
    const started = performance.now()
    try {
      const { t, ip } = await openTunnel(attempt)
      tunnel = t
      exitIp = ip
      logger.info(`mixnet tunnel ready in ${Math.round(performance.now() - started)} ms (attempt ${attempt})`)
      return
    } catch (error) {
      logger.warn(`mixnet tunnel attempt ${attempt} failed: ${(error as Error).message}`)
    }
  }
  throw new Error(`no working Nym exit after ${MAX_ATTEMPTS} tunnels`)
}

let readyPromise: Promise<void> | undefined

export const startTunnelInBackground = () => {
  readyPromise ??= connect()
  readyPromise.catch((error) => logger.error(`mixnet unavailable; requests will be refused: ${error.message}`))
  return readyPromise
}

export const getTunnelStatus = () => ({
  state: tunnel ? "ready" : readyPromise ? "connecting-or-failed" : "not-started",
  exitIp,
  attemptsUsed
})

export const getExitIp = () => exitIp

// Fail closed: a request waits for the tunnel and is refused if the tunnel never comes up.
export const routedFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString())
  if (!readyPromise) throw new Error(`mixnet not started; refusing to send ${url.host} over clearnet`)
  // TLS runs end to end inside the tunnel, so exits see only the host; plain HTTP would be readable at the exit.
  if (url.protocol !== "https:") throw new Error(`refusing plain ${url.protocol} request to ${url.host}: only https goes through the mixnet`)
  await withTimeout(readyPromise, READY_WAIT_MS, "waiting for the mixnet tunnel")
  const started = performance.now()
  try {
    const res = await send(tunnel as Tunnel, input, init)
    recordFlow({ host: url.host, route: "mixnet", ms: Math.round(performance.now() - started), ok: res.ok })
    return res
  } catch (error) {
    recordFlow({ host: url.host, route: "mixnet", ms: Math.round(performance.now() - started), ok: false })
    throw error
  }
}
