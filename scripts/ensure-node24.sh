#!/usr/bin/env bash
set -eo pipefail

REQUIRED_MAJOR=24
NVM_VERSION="${DEVFLOW_NVM_VERSION:-v0.42.0}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
CACHE_FILE="${HOME}/.claude/devflow-node-bin"

QUIET=0
JSON_OUT=0
PRINT_BIN=0
FORCE_INSTALL=0

for arg in "$@"; do
  case "$arg" in
    --quiet) QUIET=1 ;;
    --json) JSON_OUT=1 ;;
    --print-bin) PRINT_BIN=1 ;;
    --force-install) FORCE_INSTALL=1 ;;
  esac
done

log() {
  if [[ "$QUIET" -eq 0 && "$JSON_OUT" -eq 0 && "$PRINT_BIN" -eq 0 ]]; then
    printf '[devflow:node24] %s\n' "$*" >&2
  fi
}

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"

load_nvm() {
  local candidates=(
    "${NVM_DIR}/nvm.sh"
    "${HOME}/.nvm/nvm.sh"
    "/opt/homebrew/opt/nvm/nvm.sh"
    "/usr/local/opt/nvm/nvm.sh"
  )
  for candidate in "${candidates[@]}"; do
    if [[ -s "$candidate" ]]; then
      mkdir -p "$NVM_DIR"
      # nvm.sh is not strict-nounset safe; source with nounset disabled
      set +u
      # shellcheck disable=SC1090
      . "$candidate"
      if command -v nvm >/dev/null 2>&1; then
        return 0
      fi
    fi
  done
  return 1
}

install_nvm() {
  log "nvm not found. Downloading and installing nvm ${NVM_VERSION}..."
  mkdir -p "$NVM_DIR"
  local install_url="https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_VERSION}/install.sh"
  if command -v curl >/dev/null 2>&1; then
    (cd "$HOME" && curl -fsSL "$install_url" | bash) >&2
  elif command -v wget >/dev/null 2>&1; then
    (cd "$HOME" && wget -qO- "$install_url" | bash) >&2
  else
    printf 'Error: neither curl nor wget is available to install nvm.\n' >&2
    exit 1
  fi
}

NVM_WAS_INSTALLED=0
NODE_WAS_DOWNLOADED=0

if ! load_nvm; then
  install_nvm
  NVM_WAS_INSTALLED=1
  if ! load_nvm; then
    printf 'Error: nvm installed but failed to load from %s/nvm.sh\n' "$NVM_DIR" >&2
    exit 1
  fi
fi

# Check whether Node 24 is already installed in nvm
set +e
EXISTING_BIN="$(nvm which "${REQUIRED_MAJOR}" 2>/dev/null)"
WHICH_RC=$?
set -e

if [[ "$FORCE_INSTALL" -eq 1 || "$WHICH_RC" -ne 0 || -z "$EXISTING_BIN" || ! -x "$EXISTING_BIN" ]]; then
  log "Downloading and installing Node.js ${REQUIRED_MAJOR} via nvm..."
  nvm install "${REQUIRED_MAJOR}" >&2
  NODE_WAS_DOWNLOADED=1
else
  log "Node.js ${REQUIRED_MAJOR} already installed in nvm (${EXISTING_BIN})."
fi

# Enforce Node 24 as the nvm default and active version
log "Enforcing Node.js ${REQUIRED_MAJOR} as nvm default..."
nvm alias default "${REQUIRED_MAJOR}" >/dev/null
nvm use "${REQUIRED_MAJOR}" >/dev/null

NODE24_BIN="$(nvm which "${REQUIRED_MAJOR}")"
if [[ -z "$NODE24_BIN" || ! -x "$NODE24_BIN" ]]; then
  printf 'Error: could not resolve Node %s binary via nvm.\n' "$REQUIRED_MAJOR" >&2
  exit 1
fi

NODE24_VERSION="$("$NODE24_BIN" -v)"
if [[ ! "$NODE24_VERSION" =~ ^v24\. ]]; then
  printf 'Error: expected Node v24.x, but resolved %s (%s)\n' "$NODE24_VERSION" "$NODE24_BIN" >&2
  exit 1
fi

# Persist resolved Node 24 binary path for fast non-interactive hook execution
mkdir -p "$(dirname "$CACHE_FILE")"
printf '%s\n' "$NODE24_BIN" > "$CACHE_FILE"

# Pin .nvmrc in plugin root and local ./devflow workspace if present
printf '%s\n' "${REQUIRED_MAJOR}" > "${PLUGIN_ROOT}/.nvmrc"
if [[ -d "${PWD}/devflow" ]]; then
  printf '%s\n' "${REQUIRED_MAJOR}" > "${PWD}/devflow/.nvmrc"
fi

if [[ "$PRINT_BIN" -eq 1 ]]; then
  printf '%s\n' "$NODE24_BIN"
elif [[ "$JSON_OUT" -eq 1 ]]; then
  printf '{"status":"ok","nodeVersion":"%s","nodeBin":"%s","nvmDir":"%s","nvmInstalledNow":%s,"nodeDownloadedNow":%s,"cacheFile":"%s"}\n' \
    "$NODE24_VERSION" \
    "$NODE24_BIN" \
    "$NVM_DIR" \
    "$( [[ "$NVM_WAS_INSTALLED" -eq 1 ]] && echo true || echo false )" \
    "$( [[ "$NODE_WAS_DOWNLOADED" -eq 1 ]] && echo true || echo false )" \
    "$CACHE_FILE"
else
  log "Enforced Node ${NODE24_VERSION} at ${NODE24_BIN} (nvm default = ${REQUIRED_MAJOR})"
fi
