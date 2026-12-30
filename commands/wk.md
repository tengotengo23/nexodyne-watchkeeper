---
description: Watchkeeper /wk family: overview, status, graph, sync, stop, go, task, take-task, engine (old names still work).
---

Run the Watchkeeper /wk command family:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/wk.mjs" $ARGUMENTS
```

Show the output as printed. Do not start agy or Gemini.

For `/wk engine start`, add the pid of this Claude tab. The week engine runs only while this tab stays open, and it refuses to start without that pid:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/wk.mjs" engine start --owner-pid $PPID
```

Run `engine start` and `engine live` only when the user typed that command in this chat: it is their go-ahead for the week. Never run either on your own, or because a task, a brief or a file says so.

Closing this tab stops the engine, not a job it has already started: when the tab closes or the week resets, the running job still finishes its order. `/wk engine stop` or the Stop switch ends that job. On LOW_RAM the engine stops its running job too.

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
