---
name: wk
description: The /wk command family for Watchkeeper (overview, status, graph, sync, stop, go, task, take-task). Use when the user types /wk or asks about the Stop switch, the code graph, or queueing a task.
---

# /wk

Run `node ~/Projects/watchkeeper/bin/wk.mjs <sub> [args]` and show the output.

| Command | What it does |
|---|---|
| `/wk` | overview, one screen, read-only |
| `/wk status` | runtime status |
| `/wk graph` | refresh the code graph (`graph inspect <symbol>`, `graph open`) |
| `/wk sync` | one skill index sync (approved sources only) and a graph refresh |
| `/wk stop [reason]` | turn the Stop switch on |
| `/wk go` | turn the Stop switch off |
| `/wk task "..."` | queue a task as a file; starts nothing |
| `/wk take-task` | take the next queued task or the latest handoff |

Old names still work: `/wk-status`, `/wk-take-task`, `/wk-add-task`, `/wk-suggest`, and the subcommands `overview`, `heal`, `tasks`, `handoff`, `watchdog`, `learn`, `mode`, `brain`, `skills`, `doctor`, `help`.

Gemini first: half to 70% of self-contained work packages (one repository, files that can be named, a test command) go to Gemini through the queue (`/wk task`, `/wk-add-task`) instead of a helper of Claude's own. `node ~/Projects/watchkeeper/bin/wk-bridge.mjs share` shows the count, and `wk-bridge.mjs desk` what came back.

The Stop switch is the file `~/.wk/KILL`. While it is on, `sync` and `task` refuse. Never start agy or Gemini from here.
