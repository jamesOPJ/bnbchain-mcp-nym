#!/bin/bash
# Starts the MCP server from the repo folder, so it works whatever directory the agent starts it in.
# Needs Node.js 22 as "node" on PATH (or set BNBMIX_NODE to its path).
cd "$(dirname "$(readlink -f "$0")")/.." || exit 1
exec "${BNBMIX_NODE:-node}" node_modules/tsx/dist/cli.mjs src/index.ts "$@"
