#!/usr/bin/env bash
set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 1. Ensure nvm is installed, download Node 24 if missing, and enforce it as nvm default
NODE_SETUP_JSON="$(bash "${SCRIPT_DIR}/ensure-node24.sh" --json)"
NODE24_BIN="$(bash "${SCRIPT_DIR}/ensure-node24.sh" --print-bin)"

export PATH="$(dirname "$NODE24_BIN"):${PATH}"

# 2. Run environment checks, initialize ./devflow/ workspace, and discover plugins & MCPs using enforced Node 24
DOCTOR_JSON="$("$NODE24_BIN" "${SCRIPT_DIR}/workspace.ts" doctor)"
INIT_JSON="$("$NODE24_BIN" "${SCRIPT_DIR}/workspace.ts" init)"
INTEGRATIONS_JSON="$("$NODE24_BIN" "${SCRIPT_DIR}/integrations.ts" discover)"

# Ensure local ./devflow/.nvmrc enforces Node 24
if [[ -d "${PWD}/devflow" ]]; then
  printf '24\n' > "${PWD}/devflow/.nvmrc"
fi

# Install same-terminal devflow CLI launcher at ~/.local/bin/devflow (non-fatal)
mkdir -p "${HOME}/.local/bin" 2>/dev/null || true
ln -sf "${SCRIPT_DIR}/devflow-cli.sh" "${HOME}/.local/bin/devflow" 2>/dev/null || true

# Output combined JSON summary cleanly using Node 24
"$NODE24_BIN" -e '
const nodeSetup = JSON.parse(process.argv[1]);
const doctor = JSON.parse(process.argv[2]);
const init = JSON.parse(process.argv[3]);
const integrations = JSON.parse(process.argv[4]);
console.log(JSON.stringify({ nodeSetup, doctor, init, integrations }, null, 2));
' "$NODE_SETUP_JSON" "$DOCTOR_JSON" "$INIT_JSON" "$INTEGRATIONS_JSON"
