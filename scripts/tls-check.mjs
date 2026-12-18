// Does mixFetch's in-WASM TLS reject bad certificates? Each bad host must FAIL; the good one must succeed.
const repo = new URL("..", import.meta.url).pathname
const { createMixFetch } = await import(repo + "node_modules/@nymproject/mix-fetch/dist/index.js")
const mf = await createMixFetch({ iprMaxAttempts: 3 })
const only = process.env.ONLY
const allCases = [
  ["https://badssl.com/", "valid certificate (control)", true],
  ["https://self-signed.badssl.com/", "self-signed certificate", false],
  ["https://expired.badssl.com/", "expired certificate", false],
  ["https://wrong.host.badssl.com/", "certificate for another host", false],
  ["https://untrusted-root.badssl.com/", "untrusted root CA", false]
]
const cases = only ? allCases.filter((c) => c[0].includes(only)) : allCases
let pass = 0
for (const [url, what, shouldWork] of cases) {
  const s = performance.now()
  let outcome
  try {
    const r = await Promise.race([mf(url), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout 120s")), 120000))])
    await r.text(); outcome = `connected (HTTP ${r.status})`
  } catch (e) { outcome = `refused: ${String(e.message).slice(0, 90)}` }
  const ok = shouldWork ? outcome.startsWith("connected") : outcome.startsWith("refused") && !/timeout/.test(outcome)
  if (ok) pass++
  console.log(`${ok ? "PASS" : "FAIL"}  ${what.padEnd(30)} ${outcome}  (${Math.round(performance.now() - s)} ms)`)
}
console.log(`${pass}/${cases.length} as expected`)
process.exit(0)
