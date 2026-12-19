#!/usr/bin/env sh
# kinasr-gate-hook-shim
set -eu

if ! command -v node >/dev/null 2>&1; then
  echo "gate-hook: 'node' was not found on PATH. Install Node.js 20+ or bypass cooperatively with 'git push --no-verify'." >&2
  exit 1
fi

GATE_HOOK_SOURCE=""
GATE_HOOK_PATH="${KINASR_GATE_HOOK:-}"
if [ -n "$GATE_HOOK_PATH" ]; then
  GATE_HOOK_SOURCE="KINASR_GATE_HOOK"
else
  GATE_HOOK_PATH="$(git config --local --get kinasr.gateHookPath 2>/dev/null || true)"
  if [ -n "$GATE_HOOK_PATH" ]; then
    GATE_HOOK_SOURCE="git config --local kinasr.gateHookPath"
  fi
fi

if [ -z "$GATE_HOOK_PATH" ]; then
  echo "gate-hook: gate hook script path is not configured (checked KINASR_GATE_HOOK and git config --local kinasr.gateHookPath)." >&2
  echo "gate-hook: run 'node <path-to-gate-hook.mjs> install-hook' or set KINASR_GATE_HOOK." >&2
  exit 1
fi

if [ ! -f "$GATE_HOOK_PATH" ] || [ ! -r "$GATE_HOOK_PATH" ]; then
  echo "gate-hook: gate hook script at '$GATE_HOOK_PATH' (from $GATE_HOOK_SOURCE) is missing or unreadable." >&2
  echo "gate-hook: run 'node <path-to-gate-hook.mjs> install-hook' or set KINASR_GATE_HOOK." >&2
  exit 1
fi

if command -v cygpath >/dev/null 2>&1; then
  GATE_HOOK_PATH="$(cygpath -w "$GATE_HOOK_PATH")"
fi

exec node "$GATE_HOOK_PATH" pre-push "$@"
