#!/usr/bin/env bash
set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INPUT="$(cat || true)"

# Fast path: exit immediately (<2ms, zero Node spawn) unless prompt starts with /devflow:status or /devflow:tui
if [[ "$INPUT" =~ \"prompt\"[[:space:]]*:[[:space:]]*\"[[:space:]]*/devflow:status([[:space:]\"]|$) ]]; then
  printf '%s' "$INPUT" | bash "${SCRIPT_DIR}/run-node.sh" --hook-mode=prompt "${SCRIPT_DIR}/status.ts" --hook
  exit 0
fi

if [[ "$INPUT" =~ \"prompt\"[[:space:]]*:[[:space:]]*\"[[:space:]]*/devflow:tui([[:space:]\"]|$) ]]; then
  # Ensure ~/.local/bin/devflow launcher exists
  mkdir -p "${HOME}/.local/bin" 2>/dev/null || true
  ln -sf "${SCRIPT_DIR}/devflow-cli.sh" "${HOME}/.local/bin/devflow" 2>/dev/null || true

  # Always record active session metadata so [c] in TUI can resume this session
  PARSED="$(printf '%s' "$INPUT" | bash "${SCRIPT_DIR}/run-node.sh" -e '
    (async () => {
      const fs = require("fs");
      const path = require("path");
      const os = require("os");
      let data = {};
      try { data = JSON.parse(fs.readFileSync(0, "utf8")); } catch {}
      const sessionId = data.session_id || "";
      const transcriptPath = data.transcript_path || "";
      const cwd = data.cwd || process.cwd();
      const prompt = String(data.prompt || "").trim();
      const m = prompt.match(/^\/devflow:tui(?:\s+([a-zA-Z0-9_-]+))?/);
      const view = m && m[1] ? m[1] : "projects";
      const meta = { sessionId, transcriptPath, cwd, updatedAt: new Date().toISOString() };
      if (sessionId) {
        try {
          const g = path.join(os.homedir(), ".claude", "devflow-last-session.json");
          fs.mkdirSync(path.dirname(g), { recursive: true });
          fs.writeFileSync(g, JSON.stringify(meta, null, 2) + "\n");
        } catch {}
        try {
          const { resolveDevflowRoot } = await import(path.join(process.argv[1], "workspace.ts"));
          const wsDir = resolveDevflowRoot(undefined, cwd);
          if (fs.existsSync(wsDir)) {
            fs.writeFileSync(path.join(wsDir, "session.json"), JSON.stringify(meta, null, 2) + "\n");
          }
        } catch {}
      }
      if (process.env.DEVFLOW_WRAPPER === "1" && process.env.DEVFLOW_HANDOFF_FILE) {
        fs.writeFileSync(process.env.DEVFLOW_HANDOFF_FILE, JSON.stringify({ action: "tui", sessionId, view, cwd }));
      }
      process.stdout.write(JSON.stringify({ sessionId, view, wrapped: process.env.DEVFLOW_WRAPPER === "1" }));
    })();
  ' "${SCRIPT_DIR}" 2>/dev/null || true)"

  if [[ "${DEVFLOW_WRAPPER:-}" == "1" && -n "${DEVFLOW_HANDOFF_FILE:-}" && -f "${DEVFLOW_HANDOFF_FILE:-}" ]]; then
    # Locate ancestor claude process and yield the terminal to devflow-cli.sh
    pid="$$"
    claude_pid=""
    for _ in 1 2 3 4 5 6; do
      ppid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ' || true)"
      [[ -z "$ppid" || "$ppid" == "1" ]] && break
      comm="$(ps -o comm= -p "$ppid" 2>/dev/null || true)"
      if [[ "$comm" == *claude* ]]; then
        claude_pid="$ppid"
        break
      fi
      pid="$ppid"
    done

    if [[ -n "$claude_pid" ]]; then
      (sleep 0.05 && kill -TERM "$claude_pid" 2>/dev/null || true) >/dev/null 2>&1 &
    fi
    printf '{"decision":"block","reason":"Switching terminal to devflow TUI...","hookSpecificOutput":{"hookEventName":"UserPromptSubmit","suppressOriginalPrompt":true}}\n'
    exit 0
  fi
fi

exit 0
