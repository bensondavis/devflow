#!/usr/bin/env bash
set -eo pipefail

REQUIRED_MAJOR=24
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CACHE_FILE="${HOME}/.claude/devflow-node-bin"

HOOK_MODE=""
if [[ "${1:-}" == --hook-mode=* ]]; then
  HOOK_MODE="${1#--hook-mode=}"
  shift
fi

is_node24() {
  local bin="$1"
  [[ -n "$bin" && -x "$bin" ]] || return 1
  local ver
  ver="$("$bin" -v 2>/dev/null || true)"
  [[ "$ver" =~ ^v24\. ]]
}

find_nvm_node24_fast() {
  local base_dirs=(
    "${NVM_DIR:-$HOME/.nvm}/versions/node"
    "${HOME}/.nvm/versions/node"
  )
  local candidates=()
  local dir d
  for dir in "${base_dirs[@]}"; do
    [[ -d "$dir" ]] || continue
    for d in "$dir"/v24.*; do
      if [[ -x "$d/bin/node" ]]; then
        candidates+=("$d/bin/node")
      fi
    done
  done
  if [[ "${#candidates[@]}" -eq 0 ]]; then
    return 1
  fi
  # Portable semver sort (works on macOS BSD sort and GNU sort)
  printf '%s\n' "${candidates[@]}" \
    | awk -F'/' '{
        ver = $(NF-2);
        sub(/^v/, "", ver);
        print ver "\t" $0;
      }' \
    | sort -t. -k1,1n -k2,2n -k3,3n \
    | tail -n 1 \
    | cut -f2-
}

find_nvm_node24_via_shell() {
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  local scripts=(
    "${NVM_DIR}/nvm.sh"
    "${HOME}/.nvm/nvm.sh"
    "/opt/homebrew/opt/nvm/nvm.sh"
    "/usr/local/opt/nvm/nvm.sh"
  )
  local s bin
  for s in "${scripts[@]}"; do
    if [[ -s "$s" ]]; then
      set +u
      # shellcheck disable=SC1090
      . "$s" >/dev/null 2>&1 || continue
      bin="$(nvm which "${REQUIRED_MAJOR}" 2>/dev/null || true)"
      if is_node24 "$bin"; then
        printf '%s\n' "$bin"
        return 0
      fi
    fi
  done
  return 1
}

cache_node_bin() {
  local bin="$1"
  mkdir -p "$(dirname "$CACHE_FILE")" 2>/dev/null || true
  printf '%s\n' "$bin" > "$CACHE_FILE" 2>/dev/null || true
}

resolve_node24() {
  # 1. Zero-fork fast path: cached nvm Node 24 binary
  if [[ -f "$CACHE_FILE" ]]; then
    local cached
    cached="$(tr -d '\r\n' < "$CACHE_FILE")"
    if [[ -x "$cached" && "$cached" == *"/v24."*"/bin/node" ]]; then
      printf '%s\n' "$cached"
      return 0
    fi
    if is_node24 "$cached"; then
      printf '%s\n' "$cached"
      return 0
    fi
  fi

  # 2. Check nvm versions directory directly on disk (avoids sourcing nvm.sh on every hook)
  local fast_nvm
  fast_nvm="$(find_nvm_node24_fast || true)"
  if is_node24 "$fast_nvm"; then
    cache_node_bin "$fast_nvm"
    printf '%s\n' "$fast_nvm"
    return 0
  fi

  # 3. Check current PATH node
  local path_node
  path_node="$(command -v node 2>/dev/null || true)"
  if is_node24 "$path_node"; then
    cache_node_bin "$path_node"
    printf '%s\n' "$path_node"
    return 0
  fi

  # 4. Source nvm.sh as fallback
  local shell_nvm
  shell_nvm="$(find_nvm_node24_via_shell || true)"
  if is_node24 "$shell_nvm"; then
    cache_node_bin "$shell_nvm"
    printf '%s\n' "$shell_nvm"
    return 0
  fi

  return 1
}

NODE24_BIN="$(resolve_node24 || true)"

if [[ -z "$NODE24_BIN" ]]; then
  if [[ "$HOOK_MODE" == "session-start" ]]; then
    printf 'devflow plugin loaded: Node.js 24 is not installed yet. Run /devflow:setup (or bash "%s/setup.sh") to automatically download and enforce Node 24 via nvm.\n' "$SCRIPT_DIR"
    exit 0
  elif [[ "$HOOK_MODE" == "prompt" ]]; then
    SAFE_DIR="${SCRIPT_DIR//\\/\\\\}"
    SAFE_DIR="${SAFE_DIR//\"/\\\"}"
    printf '{"decision":"block","reason":"devflow: Node.js 24 is not installed yet. Run /devflow:setup (or bash %s/setup.sh) to install and enforce Node 24 via nvm.","hookSpecificOutput":{"hookEventName":"UserPromptSubmit","suppressOriginalPrompt":true}}\n' "$SAFE_DIR"
    exit 0
  elif [[ "$HOOK_MODE" == "metrics" ]]; then
    # Skip silently before Node 24 is installed
    exit 0
  elif [[ "$HOOK_MODE" == "guard" ]]; then
    # Lightweight pure-bash fallback guard before Node 24 is installed
    INPUT_PAYLOAD="$(cat || true)"
    if printf '%s' "$INPUT_PAYLOAD" | grep -Eq 'devflow[/\\]repos' && \
       printf '%s' "$INPUT_PAYLOAD" | grep -Eq '"tool_name"[[:space:]]*:[[:space:]]*"(Edit|Write|MultiEdit|NotebookEdit)"'; then
      printf 'BLOCKED BY DEVFLOW GUARD: Direct edits inside ./devflow/repos/ are prohibited. Run /devflow:setup to install Node 24 and use ./devflow/worktrees/.\n' >&2
      exit 2
    fi
    exit 0
  else
    # Normal command invocation: automatically download and enforce Node 24 via nvm
    NODE24_BIN="$(bash "${SCRIPT_DIR}/ensure-node24.sh" --print-bin)"
  fi
fi

# Put Node 24 first on PATH so child processes also inherit Node 24
export PATH="$(dirname "$NODE24_BIN"):${PATH}"

# Direct exec (no stdout buffering/capping) for hooks, streaming/interactive scripts, -e, or --verbose
SCRIPT_TARGET="${1:-}"
SCRIPT_BASE="$(basename "${SCRIPT_TARGET}" 2>/dev/null || true)"
SKIP_CAP=0

if [[ -n "$HOOK_MODE" || "${DEVFLOW_NO_TRUNCATE:-0}" == "1" || "$SCRIPT_TARGET" == "-e" || "$SCRIPT_TARGET" == "--eval" ]]; then
  SKIP_CAP=1
fi

case "$SCRIPT_BASE" in
  watch-pr.ts|tui.ts|ui-server.ts|housekeep.ts|status.ts|metrics.ts|publish.ts)
    SKIP_CAP=1
    ;;
esac

for arg in "$@"; do
  if [[ "$arg" == "--verbose" || "$arg" == "--full" ]]; then
    SKIP_CAP=1
    break
  fi
done

if [[ "$SKIP_CAP" -eq 1 ]]; then
  exec "$NODE24_BIN" "$@"
fi

# Hard stdout safety cap for non-streaming CLI scripts (prevents context-window spikes)
MAX_BYTES="${DEVFLOW_MAX_STDOUT_BYTES:-8192}"
TMP_OUT="$(mktemp "${TMPDIR:-/tmp}/devflow-out.XXXXXX")"
set +e
"$NODE24_BIN" "$@" > "$TMP_OUT"
RC=$?
set -e

BYTE_SIZE="$(wc -c < "$TMP_OUT" | tr -d ' ')"
if [[ "$BYTE_SIZE" -le "$MAX_BYTES" ]]; then
  cat "$TMP_OUT"
  rm -f "$TMP_OUT"
  exit "$RC"
fi

# Spill oversized output to ./devflow/tmp/ (or /tmp) and print a compact head/tail preview
SPILL_DIR="${TMPDIR:-/tmp}"
if [[ -d "${PWD}/devflow" ]]; then
  SPILL_DIR="${PWD}/devflow/tmp"
  mkdir -p "$SPILL_DIR" 2>/dev/null || SPILL_DIR="${TMPDIR:-/tmp}"
fi
SAFE_NAME="${SCRIPT_BASE//[^a-zA-Z0-9._-]/_}"
SPILL_FILE="${SPILL_DIR}/${SAFE_NAME:-script}-$(date +%s)-$$.out"
mv "$TMP_OUT" "$SPILL_FILE"

head -c 3500 "$SPILL_FILE"
printf '\n\n... [DEVFLOW STDOUT CAPPED: %s bytes exceeded %s-byte limit. Full output saved to: %s — inspect selectively with Read(offset, limit) or re-run with --verbose] ...\n\n' \
  "$BYTE_SIZE" "$MAX_BYTES" "$SPILL_FILE"
tail -c 1500 "$SPILL_FILE"
printf '\n'
exit "$RC"
