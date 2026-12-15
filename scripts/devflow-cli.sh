#!/usr/bin/env bash
set -eo pipefail

# Resolve symlinked script directory portably (macOS + Linux)
SOURCE="${BASH_SOURCE[0]}"
while [[ -L "$SOURCE" ]]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  [[ "$SOURCE" != /* ]] && SOURCE="$DIR/$SOURCE"
done
SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
PLUGIN_ROOT="$(cd -P "${SCRIPT_DIR}/.." && pwd)"

HANDOFF_FILE="/tmp/devflow-handoff-$$.json"
cleanup_handoff() {
  rm -f "$HANDOFF_FILE" 2>/dev/null || true
}
trap cleanup_handoff EXIT

restore_tty() {
  printf '\033[?1049l\033[?25h' >/dev/tty 2>/dev/null || true
  stty sane </dev/tty 2>/dev/null || true
}

read_handoff_field() {
  local field="$1"
  bash "${SCRIPT_DIR}/run-node.sh" -e '
    const fs = require("fs");
    try {
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.stdout.write(String(data[process.argv[2]] ?? ""));
    } catch {}
  ' "$HANDOFF_FILE" "$field" 2>/dev/null || true
}

run_switcher_loop() {
  local start_mode="$1"
  shift || true
  local mode="$start_mode"
  local view_arg=""
  local resume_id=""
  local extra_args=("$@")

  export DEVFLOW_WRAPPER=1
  export DEVFLOW_HANDOFF_FILE="$HANDOFF_FILE"

  while true; do
    rm -f "$HANDOFF_FILE"

    if [[ "$mode" == "tui" ]]; then
      local tui_args=()
      [[ -n "$view_arg" ]] && tui_args+=(--view "$view_arg")
      set +e
      bash "${SCRIPT_DIR}/run-node.sh" "${SCRIPT_DIR}/tui.ts" "${tui_args[@]}" "${extra_args[@]}"
      local rc=$?
      set -e
      extra_args=()
      view_arg=""
      restore_tty

      if [[ -f "$HANDOFF_FILE" ]]; then
        local action
        action="$(read_handoff_field action)"
        if [[ "$action" == "claude" ]]; then
          resume_id="$(read_handoff_field sessionId)"
          mode="claude"
          continue
        fi
      fi

      if [[ "$rc" -eq 42 ]]; then
        mode="claude"
        continue
      fi
      break
    else
      local claude_args=()
      if [[ -n "$resume_id" ]]; then
        claude_args+=(--resume "$resume_id")
      elif [[ ${#extra_args[@]} -gt 0 ]]; then
        claude_args+=("${extra_args[@]}")
      fi
      extra_args=()
      resume_id=""

      set +e
      claude "${claude_args[@]}"
      local crc=$?
      set -e
      restore_tty

      if [[ -f "$HANDOFF_FILE" ]]; then
        local action
        action="$(read_handoff_field action)"
        if [[ "$action" == "tui" ]]; then
          view_arg="$(read_handoff_field view)"
          resume_id="$(read_handoff_field sessionId)"
          mode="tui"
          continue
        fi
      fi
      exit "$crc"
    fi
  done
}

install_cli() {
  local bin_dir="${HOME}/.local/bin"
  mkdir -p "$bin_dir"
  ln -sf "${SCRIPT_DIR}/devflow-cli.sh" "${bin_dir}/devflow"
  printf 'Installed devflow CLI at %s/devflow -> %s/devflow-cli.sh\n' "$bin_dir" "$SCRIPT_DIR"
  if [[ ":${PATH}:" != *":${bin_dir}:"* ]]; then
    printf 'Note: add %s to your PATH (e.g. export PATH="%s:$PATH") to run `devflow` directly.\n' "$bin_dir" "$bin_dir"
  fi
}

cmd="${1:-claude}"
case "$cmd" in
  tui)
    shift
    run_switcher_loop tui "$@"
    ;;
  claude)
    shift
    run_switcher_loop claude "$@"
    ;;
  status)
    shift
    exec bash "${SCRIPT_DIR}/run-node.sh" "${SCRIPT_DIR}/status.ts" "$@"
    ;;
  metrics)
    shift
    exec bash "${SCRIPT_DIR}/run-node.sh" "${SCRIPT_DIR}/metrics.ts" summary "$@"
    ;;
  ui)
    shift
    exec bash "${SCRIPT_DIR}/run-node.sh" "${SCRIPT_DIR}/ui-server.ts" "${1:-start}" "${@:2}"
    ;;
  install)
    install_cli
    ;;
  -h|--help|help)
    cat <<EOF
devflow — Same-terminal Claude Code + TUI switcher

Usage:
  devflow [claude-args...]     Start Claude Code with seamless /devflow:tui switching
  devflow tui [--view <tab>]   Open the interactive TUI (press [c] to return to Claude)
  devflow metrics              Print JSON token & cost metrics for the workspace
  devflow status               Print workspace status
  devflow ui [start|stop]      Start/stop the Web UI dashboard
  devflow install              Install symlink at ~/.local/bin/devflow
EOF
    ;;
  *)
    run_switcher_loop claude "$@"
    ;;
esac
