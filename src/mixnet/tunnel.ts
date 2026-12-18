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
const SETUP_TIMEOUT_MS = 60_000
let requestTimeoutMs = 60_000
const HEALTH_INTERVAL_MS = Number(process.env.BNBMIX_HEALTH_INTERVAL_MS || 300_000)
const MAX_ATTEMPTS = 3
const READY_WAIT_MS = 180_000

type Current = { mod: TunnelModule; t: Tunnel }
type Hooks = { beforeConnect?: () => void; afterConnect?: () => void }

let current: Current | undefined
let exitIp: string | undefined
let attemptsUsed = 0
let modulesLoaded = 0
let reconnects = 0
let reconnecting = false
let lastProbe: { at: string; ok: boolean; ms: number } | undefined
let readyPromise: Promise<void> | undefined
let hooks: Hooks = {}

const withTimeout = <T>(promise: Promise<T>, ms: number, what: string) =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms).unref())
  ])

const send = async (t: Tunnel, input: string | URL | Request, init?: RequestInit) => {
  const request = await toMixRequest(input, init)
  return toResponse(await t.mixFetch(request.url, request.init)) as Response
}

// The WASM tunnel can be set up only once per module instance and never again after a disconnect,
// so each tunnel imports a fresh copy of the module and joins with a new client identity.
const loadFreshTunnelModule = async () => {
  const entry = pathToFileURL(require.resolve("@nymproject/mix-tunnel")).href
  return (await import(`${entry}?tunnel=${++modulesLoaded}`)) as TunnelModule
}

const disconnect = (mod: TunnelModule) => withTimeout(mod.disconnectMixTunnel(), 5_000, "disconnect").catch(() => undefined)

const probe = async (t: Tunnel) => {
  const started = performance.now()
  try {
    const res = await withTimeout(send(t, PROBE_URL), PROBE_TIMEOUT_MS, "exit probe")
    const ip = (await res.text()).trim()
    lastProbe = { at: new Date().toISOString(), ok: true, ms: Math.round(performance.now() - started) }
    return ip
  } catch (error) {
    lastProbe = { at: new Date().toISOString(), ok: false, ms: Math.round(performance.now() - started) }
    throw error
  }
}

const openTunnel = async (): Promise<Current & { ip: string }> => {
  const mod = await loadFreshTunnelModule()
  try {
    // setupMixTunnel can hang forever (seen on a long-running demo), so it gets a deadline too.
    await withTimeout(mod.setupMixTunnel({ iprMaxAttempts: 3, clientId: `bnbmix-${randomUUID()}` }), SETUP_TIMEOUT_MS, "tunnel setup")
    const t = await mod.getMixTunnel()
    // A tunnel can report ready through an exit that never answers, so prove it with a real request.
    return { mod, t, ip: await probe(t) }
  } catch (error) {
    await disconnect(mod)
    throw error
  }
}

const connect = async () => {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    attemptsUsed++
    const started = performance.now()
    try {
      const { mod, t, ip } = await openTunnel()
      current = { mod, t }
      exitIp = ip
      logger.info(`mixnet tunnel ready in ${Math.round(performance.now() - started)} ms (attempt ${attempt})`)
      return
    } catch (error) {
      logger.warn(`mixnet tunnel attempt ${attempt} failed: ${(error as Error).message}`)
    }
  }
  throw new Error(`no working Nym exit after ${MAX_ATTEMPTS} tunnels`)
}

// The bypass guard learns the new entry gateway while a tunnel is being built, then re-arms.
const establish = () => {
  hooks.beforeConnect?.()
  const p = connect()
  p.then(hooks.afterConnect, hooks.afterConnect)
  p.catch((error) => logger.error(`mixnet unavailable; requests will be refused: ${error.message}`))
  return p
}

const reconnect = async (reason: string) => {
  if (reconnecting) return
  reconnecting = true
  logger.warn(`mixnet exit unhealthy (${reason}); opening a fresh tunnel`)
  const old = current
  current = undefined
  if (old) await disconnect(old.mod)
  readyPromise = establish()
  try {
    await readyPromise
    reconnects++
  } catch {
    // establish() already logged it; requests keep failing closed until the next health check.
  } finally {
    reconnecting = false
  }
}

// An exit can die hours after it was proven; probe it on a timer and replace it after two misses in a row.
let checking = false
const checkHealth = async () => {
  if (reconnecting || checking) return
  checking = true
  try {
    if (!current) return await reconnect("no tunnel")
    for (let miss = 0; miss < 2; miss++) {
      try {
        exitIp = await probe(current.t)
        return
      } catch {
        // try once more before replacing the tunnel
      }
    }
    await reconnect("two failed exit probes")
  } finally {
    checking = false
  }
}

export const startTunnelInBackground = (h: Hooks = {}) => {
  if (readyPromise) return readyPromise
  hooks = h
  readyPromise = establish()
  setInterval(() => void checkHealth(), HEALTH_INTERVAL_MS).unref()
  return readyPromise
}

export const getTunnelStatus = () => ({
  state: current ? "ready" : reconnecting ? "reconnecting" : readyPromise ? "connecting-or-failed" : "not-started",
  exitIp,
  attemptsUsed,
  reconnects,
  lastProbe
})

export const getExitIp = () => exitIp

// Model calls carry large prompts and can take over a minute through the mixnet.
export const setRequestTimeout = (ms: number) => {
  requestTimeoutMs = ms
}

// Opens a fresh tunnel through another exit now (used by the health check, and by tests).
export const replaceTunnel = (reason: string) => reconnect(reason)

// Fail closed: a request waits for the tunnel and is refused if the tunnel never comes up.
export const routedFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString())
  if (!readyPromise) throw new Error(`mixnet not started; refusing to send ${url.host} over clearnet`)
  // TLS runs end to end inside the tunnel, so exits see only the host; plain HTTP would be readable at the exit.
  if (url.protocol !== "https:") throw new Error(`refusing plain ${url.protocol} request to ${url.host}: only https goes through the mixnet`)
  await withTimeout(readyPromise, READY_WAIT_MS, "waiting for the mixnet tunnel")
  if (!current) throw new Error(`mixnet tunnel unavailable; refusing to send ${url.host} over clearnet`)
  const started = performance.now()
  try {
    const res = await withTimeout(send(current.t, input, init), requestTimeoutMs, `request to ${url.host}`)
    recordFlow({ host: url.host, route: "mixnet", ms: Math.round(performance.now() - started), ok: res.ok })
    return res
  } catch (error) {
    recordFlow({ host: url.host, route: "mixnet", ms: Math.round(performance.now() - started), ok: false })
    // A failed request is the earliest sign of a dying exit: check now instead of waiting for the timer.
    void checkHealth()
    throw error
  }
}
