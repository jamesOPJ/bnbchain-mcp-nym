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

export const recordFlow = (flow: Omit<Flow, "at">) => {
  flows.push({ at: new Date().toISOString(), ...flow })
}

export const getFlows = (): readonly Flow[] => flows
