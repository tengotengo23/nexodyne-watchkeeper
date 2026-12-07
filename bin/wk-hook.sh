#!/bin/sh
# P2-305 INT (review of R1, should-fix 1): starts the safety check (bin/wk-hook.mjs) for hooks/hooks.json with the node that
# Watchkeeper's other starters look for: WK_NODE first, then PATH, then the usual places, in the order of wk-run in
# bin/antigravity-bundle.mjs. hooks.json used to call a bare "node", which is found through PATH alone: a Claude Code started as
# an app or from an IDE often has no Homebrew on its PATH, and every tool call was then blocked, reads too.
# Usage: /bin/sh wk-hook.sh PreToolUse | Stop [--then <script>]   the hook's input on stdin; every word goes on to wk-hook.mjs
#        /bin/sh wk-hook.sh --node                                 prints the node it would start (the doctor asks this)
# With no node anywhere the check cannot run, so nothing is let through, in the first week too: PreToolUse exits 2 with a plain
# reason. Stop blocks once per turn and lets the next stop through (stop_hook_active), as bin/wk-hook.mjs does for a check that
# fails, so a missing node cannot keep a session running forever. Only the shell's own commands run here: no other program is
# started before node.
pick() { for c in "$@"; do if [ -n "$c" ] && [ -f "$c" ] && [ -x "$c" ]; then printf '%s\n' "$c"; return 0; fi; done; return 1; }
bin=$(pick "${WK_NODE:-}" "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "${HOME:-/nonexistent}/.volta/bin/node" /usr/bin/node)
if [ "${1:-}" = "--node" ]; then
  [ -n "$bin" ] || exit 127
  printf '%s\n' "$bin"
  exit 0
fi
case $0 in */*) here=${0%/*} ;; *) here=. ;; esac
if [ -n "$bin" ]; then exec "$bin" "$here/wk-hook.mjs" "$@"; fi

why='no Node.js was found to run the safety check (looked at WK_NODE, PATH, /opt/homebrew/bin, /usr/local/bin, ~/.volta/bin and /usr/bin). Install Node.js 20 or newer (nodejs.org) or set WK_NODE, then start a new session.'
if [ "${1:-}" = "Stop" ]; then
  again=''
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in *'"stop_hook_active":true'* | *'"stop_hook_active": true'*) again=1 ;; esac
  done
  if [ -n "$again" ]; then
    echo "watchkeeper: $why The stop goes through: this stop was blocked once already." >&2
    exit 0
  fi
fi
echo "watchkeeper blocked (check failed): $why" >&2
exit 2
