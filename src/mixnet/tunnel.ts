import { createMixFetch, disconnectMixTunnel, mixFetch } from "@nymproject/mix-fetch"

import logger from "@/utils/logger"
import { recordFlow } from "./flows"

const PROBE_URL = "https://api.ipify.org"
const PROBE_TIMEOUT_MS = 20_000
const MAX_TUNNEL_ATTEMPTS = 3

let ready = false
let exitIp: string | undefined

const withTimeout = <T>(promise: Promise<T>, ms: number, what: string) =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms))
  ])

// A tunnel can come up "ready" through an exit that never answers, so prove it with a real request.
const probeExit = async () => {
  const res = await withTimeout(mixFetch(PROBE_URL), PROBE_TIMEOUT_MS, "exit probe")
  return (await res.text()).trim()
}

export const startTunnel = async () => {
  for (let attempt = 1; attempt <= MAX_TUNNEL_ATTEMPTS; attempt++) {
    const started = performance.now()
    try {
      await createMixFetch({ iprMaxAttempts: 3 })
      exitIp = await probeExit()
      ready = true
      logger.info(`mixnet tunnel ready in ${Math.round(performance.now() - started)} ms (attempt ${attempt})`)
      return
    } catch (error) {
      logger.warn(`mixnet tunnel attempt ${attempt} failed: ${(error as Error).message}`)
      await disconnectMixTunnel().catch(() => undefined)
    }
  }
  throw new Error(`mixnet tunnel failed after ${MAX_TUNNEL_ATTEMPTS} attempts; refusing to run without it`)
}

export const getExitIp = () => exitIp

export const routedFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString())
  if (!ready) throw new Error(`mixnet tunnel not ready; refusing to send ${url.host} over clearnet`)
  const started = performance.now()
  try {
    const res = await mixFetch(input as string, init)
    recordFlow({ host: url.host, route: "mixnet", ms: Math.round(performance.now() - started), ok: res.ok })
    return res
  } catch (error) {
    recordFlow({ host: url.host, route: "mixnet", ms: Math.round(performance.now() - started), ok: false })
    throw error
  }
}
