import { mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { getFlows } from "./flows"
import { getExitIp } from "./tunnel"

const REPORT_DIR = process.env.BNBMIX_REPORT_DIR || join(homedir(), ".bnbmix", "reports")

export const writeSessionReport = () => {
  mkdirSync(REPORT_DIR, { recursive: true })
  const file = join(REPORT_DIR, `session-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
  writeFileSync(file, JSON.stringify({ exitIp: getExitIp(), flows: getFlows() }, null, 2))
  return file
}
