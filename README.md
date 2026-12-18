# BNB Chain MCP over Nym

**Your AI agent uses BNB Chain. Your RPC provider never learns who it is.**

This is the official [BNB Chain MCP server](https://github.com/bnb-chain/bnbchain-mcp) (the tools Claude, Cursor and other agents use to read BSC and send transactions), with every request sent through the [Nym mixnet](https://nym.com), and a routing report that proves it.

Live demo: https://bnb-nym.kubrai.xyz (press the button: a real BSC testnet query goes through Nym and you see the exit IP).

Video (2 min, real recordings): https://youtu.be/fyTDacPqEcM

## The problem

An agent that checks balances, reads contracts and sends transactions makes dozens of RPC calls per session. The RPC provider sees the IP of the machine running the agent next to every address it asks about. That ties every address it asks about to the person and the place behind that IP, even when the wallets were never used together on-chain.

## What this does

1. **Joins the mixnet when the server starts** (20 to 30 seconds). If the first exit never answers (we saw this on about half of the starts), it opens a fresh tunnel through another exit, in the same process. It then checks the exit every few minutes and replaces one that stops answering.
2. **Sends every tool request through Nym.** EVM JSON-RPC (reads, `eth_sendRawTransaction`) and the DappBay API go through `mixFetch`. The provider sees a Nym exit IP.
3. **Blocks anything that tries to go around it.** A guard intercepts every outbound TCP connection the process opens. Hosts contacted while joining the mixnet (the Nym directory and the entry gateway) are declared clearnet exceptions; any other connection is refused before its DNS lookup and before the TCP handshake, also after an exit is replaced.
4. **Fails closed.** If no tunnel comes up, tool calls are refused; nothing is sent over clearnet instead.
5. **Proves it.** The `get_mixnet_status` tool shows the exit IP, every host contacted and its route, and blocked connections. Each session writes a report when the agent disconnects.

## Routing report

`scripts/routing-report.ts` produces the four parts the Nym track asks for. Latest run: [reports/](reports/).

| Part | Result |
|---|---|
| Each outbound flow, mixnet or clearnet | RPC, transaction broadcast and DappBay: mixnet. Nym directory and entry gateway: declared clearnet exceptions. Greenfield: switched off (see limits). MCP client to server: local stdio. |
| Source IP seen by an echo service | On a GitHub-hosted runner ([run](https://github.com/jamesOPJ/bnbchain-mcp-nym/actions/runs/50317620179)): direct 3.42.157.x, AS16509 Amazon (US); through the mixnet 103.82.101.x, AS56630 Melbikomas (FR). Run it yourself: Actions → *Routing report (GitHub runner)* → Run workflow. (Reports produced on the demo machine withhold its own IP.) |
| Bypass check | After start-up, a direct HTTPS request and a direct connection to an IP address are refused before they connect (a local listener sees 0 connections), and again after the exit is replaced: PASS, 5/5. Run `scripts/guard-check.ts`. |
| Latency, at least three real flows | BSC testnet RPC, BSC mainnet RPC, Chainlink BNB/USD read, DappBay API: direct 10 to 330 ms; mixnet 1 to 15 s for the first request to a host, then about 0.7 to 3.6 s. |

## Route the whole agent, not only its tools

The tools are only half of an agent's traffic; the other half is its own model calls. `scripts/model-proxy.ts` covers that half for Claude Code (tested). Other command-line agents that let you set their API base URL could point at it with `BNBMIX_MODEL_UPSTREAM` (untested); desktop apps whose model calls cannot be redirected (Cursor, ChatGPT, Claude Desktop) are not covered.

```bash
node node_modules/tsx/dist/cli.mjs scripts/model-proxy.ts   # terminal 1: joins the mixnet
bin/claude-over-nym.sh                                     # terminal 2: Claude Code, as usual
```

- Model calls (`/v1/messages`) are sent to the local proxy (`ANTHROPIC_BASE_URL`) and forwarded to `https://api.anthropic.com` through the same mixnet tunnel. Anthropic sees a Nym exit IP.
- Everything else Claude Code tries to reach goes to a second local port (`HTTPS_PROXY`) that refuses it and logs only the host. In our sessions that was 2 to 6 auxiliary requests to `api.anthropic.com`; the agent kept working.
- `scripts/agent-audit.sh` runs the agent under `strace` and lists every `connect()` it makes ([reports/agent-audit.txt](reports/agent-audit.txt)):

| Run | Connections from the agent process to anything other than localhost | Result |
|---|---|---|
| With the proxies (a session using the BNB tools) | 0 (only 127.0.0.1:8645 and :8646) | PASS |
| Baseline, no proxies (`AUDIT_BASELINE=1`) | 21 TCP connections (Anthropic and other hosts, IPv4 and IPv6; port-0 address-selection probes not counted) | FAIL |

The MCP servers the agent starts are detached from the trace at `execve`; this server is covered by its own bypass guard.

### Is my API key or login safe going through Nym?

Yes, as long as two things hold, and both are checked:

- **TLS stays end to end.** The TLS session to `api.anthropic.com` (or any RPC) runs inside the tunnel, from this process to the destination. Nym nodes, including the exit, see the destination host and the traffic size, not the headers or the body. Plain `http://` is refused, so a key can never cross an exit unencrypted.
- **Certificates are verified.** Otherwise a malicious exit could pretend to be Anthropic. `scripts/tls-check.mjs` connects through the mixnet to badssl.com test hosts: self-signed, expired, wrong-host and untrusted-root certificates are all refused, the valid control connects (5/5 as expected).

Credentials pass through the local proxy in memory only; headers and bodies are never logged (only method, path, status and time).

## Why Nym, not a VPN or Tor

- A VPN company sees both your IP and every request. In the mixnet, packets are mixed and delayed across independent nodes, so no single node knows both who you are and what you asked.
- Only the agent's server goes through Nym. Nothing to install system-wide, nothing else on the machine is affected.
- It needs no account and no payment: Nym's SDK connects without credentials.
- Why not NymVPN? It routes the whole device and has to be installed and run by the user; this routes only the agent's own traffic, inside its process, and fails closed when the mixnet is down.
- Why not Nym's [anon-rpc-worker](https://github.com/nymtech/anon-rpc-worker)? It is built for browser wallets that adopt the anon-rpc standard and run the worker in a sandboxed harness. Agents run in Node outside a browser, and their traffic is more than RPC: APIs like DappBay, and the model calls.

## Install

Needs Node.js 22. It is a standard stdio MCP server, so any MCP client can start it (Claude Code, Claude Desktop, Cursor, Codex CLI, Gemini CLI and others). We tested it with Claude Code.

```bash
git clone https://github.com/jamesOPJ/bnbchain-mcp-nym
cd bnbchain-mcp-nym && npm install

# Claude Code (any directory)
claude mcp add bnb-nym -- "$PWD/bin/bnb-nym-mcp.sh"
```

Claude Desktop / Cursor (`mcpServers`):

```json
{
  "bnb-nym": {
    "command": "/path/to/bnbchain-mcp-nym/bin/bnb-nym-mcp.sh",
    "env": { "PRIVATE_KEY": "only if you want write tools", "BNBMIX_NODE": "path to Node 22, if node on PATH is older" }
  }
}
```

Then ask your agent: "Check the mixnet status, then get the latest BSC block." Tool calls made in the first half minute wait for the tunnel.

To reproduce the report: `node node_modules/tsx/dist/cli.mjs scripts/routing-report.ts` (writes to `reports/`), `node node_modules/tsx/dist/cli.mjs scripts/guard-check.ts` (bypass checks, exit code 0 means PASS) and `node scripts/tls-check.mjs` (certificate checks).

## Tested end to end

A Claude agent connected to this server, over Nym: checked the mixnet status, read a BSC testnet balance, sent 0.001 tBNB (transaction `0x7f0cda9254cf798da4bbe92f2ff34f8cb2e75a3d3ac64b018df9ad5d2c200fc6` on BSC testnet) and summarised the routes. 10 RPC requests went through the mixnet, 0 direct connections were blocked, the only clearnet hosts were the two Nym bootstrap hosts.

## Limits

- The first request to each host takes 7 to 15 seconds; after that about 1 second. Not suited to latency-sensitive trading.
- Greenfield storage tools are not registered in mixnet mode: the Greenfield SDK uses its own HTTP clients (cross-fetch, cosmjs) that cannot be routed through the mixnet yet, and the guard would cut them.
- Your wallet address is still public on-chain. This hides who is asking, not what is on the chain.
- Within one session every request leaves from the same exit, so a provider can still tell that one anonymous client asked about several addresses in that session. It cannot tell who that client is.
- Connecting to Nym itself is visible: your network can see that you use Nym (the two bootstrap hosts), not what you send.
- Without the model proxy, only this server's traffic goes through Nym: the agent's own connection to its model provider, other MCP servers and other apps on the machine are not routed. With it, Claude Code's model calls are routed too, but other MCP servers and other apps still are not. Either way the model provider sees the prompts, including the addresses you ask about: Nym hides who is asking, not what is asked. For whole-device routing, use NymVPN.
- Model calls through the mixnet take 25 to 70 seconds per turn (Claude Code sends large prompts; the response is delivered when complete, not streamed), against a few seconds direct.
- Claude Code's auxiliary requests that do not use the base URL are refused. If one of them is a login refresh, a long session may need a restart.
- Transfer confirmation (preview, then confirm) is on by default. Turn it off only on testnet.

## How it is built

| File | Role |
|---|---|
| `src/mixnet/tunnel.ts` | Opens the tunnel, proves the exit with a probe request, retries with a fresh WASM module and client identity, fail-closed `routedFetch` |
| `src/mixnet/guard.ts` | Bypass guard on `diagnostics_channel` `net.client.socket`, decided after DNS lookup |
| `src/mixnet/tools.ts` | `get_mixnet_status` tool |
| `src/mixnet/report.ts`, `flows.ts` | Per-session flow log and report |
| `src/evm/services/clients.ts`, `src/dappbay/client.ts` | viem and DappBay use the mixnet fetch |
| `scripts/routing-report.ts`, `scripts/bypass-check.ts` | Report and bypass proof |
| `site/` | The live demo |

Built for the BNB Privacy Hackathon (Nym track). Fork of [bnb-chain/bnbchain-mcp](https://github.com/bnb-chain/bnbchain-mcp) (MIT); the original README is in [docs/UPSTREAM_README.md](docs/UPSTREAM_README.md).
