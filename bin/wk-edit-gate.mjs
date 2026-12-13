#!/usr/bin/env node
// PreToolUse hook for a Claude Code session that does not load the Watchkeeper plugin (your own tabs, P2-356).
// It holds the two edit rules of the protocol rule and nothing else: no policy, no kill switch, no log.
// Register it in ~/.claude/settings.json with the matcher "Write|Edit|MultiEdit" (README, "Edit rules in your own Claude Code tabs").
// Exit 2 refuses the call and tells the model why. Any error lets the call through: this hook never stops your work.
import { editGate, stdin } from './lib.mjs';
let why = null;
try { const ev = stdin(); why = editGate(ev.tool_name, ev.tool_input, ev.cwd); } catch {}
if (why) { console.error('watchkeeper blocked (edit): ' + why); process.exit(2); }
process.exit(0);
