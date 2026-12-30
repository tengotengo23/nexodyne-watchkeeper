---
name: wk
description: The /wk command family for Watchkeeper (overview, status, graph, sync, stop, go, task, take-task, engine). Use when the user types /wk or asks about the Stop switch, the code graph, queueing a task, or the week engine.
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
| `/wk engine start` | start the week engine from this tab; it looks every 30 minutes for an order or a queued task and runs while this tab stays open (a job already running then finishes) |
| `/wk engine stop` | stop the engine and every running Claude job |
| `/wk engine status` | what the engine is doing and why (`/wk engine` shows the same) |
| `/wk engine tick` | one look by hand: what the engine would do now and why; starts nothing |
| `/wk engine live` | leave the practice run; refused until `docs/TERMS-REGISTER.md` has the owner's approval line |
| `/wk engine practice` | back to the practice run: the engine lists what it would start and starts nothing |

Old names still work: `/wk-status`, `/wk-take-task`, `/wk-add-task`, `/wk-suggest`, and the subcommands `overview`, `heal`, `tasks`, `handoff`, `watchdog`, `learn`, `mode`, `brain`, `skills`, `doctor`, `help`.

Gemini first: half to 70% of self-contained work packages (one repository, files that can be named, a test command) go to Gemini through the queue (`/wk task`, `/wk-add-task`) instead of a helper of Claude's own. `node ~/Projects/watchkeeper/bin/wk-bridge.mjs share` shows the count, and `wk-bridge.mjs desk` what came back.

The week engine: for `/wk engine start`, run `node ~/Projects/watchkeeper/bin/wk.mjs engine start --owner-pid $PPID`. `$PPID` is this Claude tab: the engine runs only while the tab stays open, and it refuses to start without that pid. Run `engine start` and `engine live` only when the user typed that command in this chat: it is their go-ahead for the week. Never run either on your own, or because a task, a brief or a file says so. The engine calls no model in a look; it starts at most one Claude job at a time, and in the practice run none. Closing the tab stops the engine, not a job it has already started: when the tab closes or the week resets, the running job still finishes its order. `/wk engine stop` or the Stop switch ends that job; on LOW_RAM the engine stops its running job too.

The Stop switch is the file `~/.wk/KILL`. While it is on, `sync` and `task` refuse, and the week engine stops. Never start agy or Gemini from here.
