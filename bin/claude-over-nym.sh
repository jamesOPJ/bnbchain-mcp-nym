#!/bin/bash
# Runs Claude Code with its model traffic through the Nym mixnet and everything else it tries refused.
# Start the proxy first in another terminal:  node node_modules/tsx/dist/cli.mjs scripts/model-proxy.ts
PORT="${BNBMIX_MODEL_PROXY_PORT:-8645}"
export ANTHROPIC_BASE_URL="http://127.0.0.1:${PORT}"
export HTTPS_PROXY="http://127.0.0.1:$((PORT + 1))" HTTP_PROXY="http://127.0.0.1:$((PORT + 1))"
export NO_PROXY="127.0.0.1,localhost"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
exec claude "$@"
