#!/usr/bin/env bash
set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INPUT="$(cat || true)"

# Fast path: exit immediately (<2ms, zero Node spawn) unless prompt starts with /devflow:status
if [[ ! "$INPUT" =~ \"prompt\"[[:space:]]*:[[:space:]]*\"[[:space:]]*/devflow:status([[:space:]\"]|$) ]]; then
  exit 0
fi

printf '%s' "$INPUT" | bash "${SCRIPT_DIR}/run-node.sh" --hook-mode=prompt "${SCRIPT_DIR}/status.ts" --hook
