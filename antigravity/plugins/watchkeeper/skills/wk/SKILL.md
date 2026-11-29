---
name: wk
description: The /wk command family for Watchkeeper (overview, status, graph, sync, stop, go, task, take-task, and /schedule /wk-take-task). Use when the user types /wk or asks about the Stop switch, the code graph, or queueing/scheduling a task.
---

# /wk

Run `"{{NODE}}" "{{WK_BIN_DIR}}/wk.mjs" <sub> [args]` and show the output.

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
| `/schedule /wk-take-task` | schedule `/wk take-task` every 30 minutes in this same conversation (`*/30 * * * *`, `IsDaemon: true`; see the `wk-take-task` skill) |

Old names still work: `/wk-status`, `/wk-take-task`, `/wk-add-task`, `/wk-suggest`, and the subcommands `overview`, `heal`, `tasks`, `handoff`, `watchdog`, `learn`, `mode`, `brain`, `skills`, `doctor`, `help`.

The Stop switch is the file `~/.wk/KILL`. While it is on, `sync` and `task` refuse. Never start agy or Gemini from here.
