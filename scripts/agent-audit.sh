#!/bin/bash
# Audits the agent process itself: runs Claude Code under strace and lists every connect() it makes.
# Expected: only 127.0.0.1:8645 (model proxy -> Nym) and 127.0.0.1:8646 (blocking proxy).
# Child processes it starts (MCP servers) are detached at execve; they are covered by their own bypass guard.
# Usage: scripts/agent-audit.sh <claude args...>   (start scripts/model-proxy.ts first)
set -euo pipefail
PORT="${BNBMIX_MODEL_PROXY_PORT:-8645}"
OUT="${AUDIT_OUT:-reports/agent-audit-$(date -u +%Y-%m-%dT%H-%M-%SZ).txt}"
TRACE="$(mktemp)"
# AUDIT_BASELINE=1 runs the agent without the proxies, to show what the audit catches.
if [ -z "${AUDIT_BASELINE:-}" ]; then
  export ANTHROPIC_BASE_URL="http://127.0.0.1:${PORT}"
  export HTTPS_PROXY="http://127.0.0.1:$((PORT + 1))" HTTP_PROXY="http://127.0.0.1:$((PORT + 1))" NO_PROXY="127.0.0.1,localhost"
  export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
fi
CLAUDE_BIN="$(readlink -f "$(command -v claude)")"
strace -f -b execve -qq -e trace=connect -o "$TRACE" "$CLAUDE_BIN" "$@" < /dev/null
{
  echo "# Agent process audit — $(date -u +%Y-%m-%dT%H:%M:%SZ)${AUDIT_BASELINE:+ (BASELINE: no proxies)}"
  echo "connect() calls made by the Claude Code process (IPv4 and IPv6), grouped by destination:"
  grep -oE 'sin6?_port=htons\([0-9]+\), sin6?_(addr=inet_addr\("[0-9.]+"\)|flowinfo[^,]*, inet_pton\(AF_INET6, "[^"]+")' "$TRACE" | sort | uniq -c || true
  CONNECTS=$(grep -oE 'sin6?_port=htons\([0-9]+\), sin6?_(addr=inet_addr\("[0-9.]+"\)|flowinfo[^,]*, inet_pton\(AF_INET6, "[^"]+")' "$TRACE" || true)
  # connect() with port 0 is an address-selection probe (no packet is sent), not a connection.
  PROBES=$(printf '%s\n' "$CONNECTS" | { grep -c 'htons(0)' || true; })
  OTHER=$(printf '%s\n' "$CONNECTS" | grep -v 'htons(0)' | { grep -vE "inet_addr\(\"127\.0\.0\.(1|53)\"\)|\"::1\"|^$" || true; } | wc -l)
  echo "Connections to anything other than localhost: ${OTHER} (address-selection probes with port 0, not counted: ${PROBES})"
  if [ "$OTHER" -eq 0 ]; then echo "Result: PASS, the agent process reached the internet only through the local proxies"; else echo "Result: FAIL"; fi
} | tee "$OUT"
rm -f "$TRACE"
