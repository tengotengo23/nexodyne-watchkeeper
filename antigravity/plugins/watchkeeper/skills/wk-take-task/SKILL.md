---
name: wk-take-task
description: >-
  Takes the next task from the Watchkeeper queue, does it in its own git worktree, runs its test and finishes with done,
  so Watchkeeper can check it and merge it by itself under the merge policy. Use it when the owner types /wk-take-task,
  when the owner types /schedule /wk-take-task (or /schedule /wk take-task) to run every 30 minutes in the same conversation,
  when an automation says to take the next Watchkeeper task, or when the owner asks you to work through the queue.
---

Part of the /wk family (`/wk`, `/wk status`, `/wk graph`, `/wk sync`, `/wk stop`, `/wk go`, `/wk task`, `/wk take-task`). This is an alias.


# Take a Watchkeeper task

The owner and Claude put work for you in a queue. You take one task, do it in a separate git worktree, and finish with `done`. Watchkeeper then checks that you changed only the allowed files and that the test passes. Only then does Watchkeeper merge it by itself under the merge policy (`merge_policy` in config/gemini.json): auto merges at once after a fresh check, review waits for Claude and then merges by itself, and only under ask does the owner see "Gemini finished … Merge it?" and answer with one press. You work on one task at a time. You never merge, commit or push yourself.

## Schedule in this conversation (`/schedule /wk-take-task`)

When the owner writes `/schedule /wk-take-task` or `/schedule /wk take-task` (or asks to schedule `/wk-take-task` without naming another interval), **do not ask cadence or time questions and do not create a `sidecar.json`**. Start a recurring schedule in **this same conversation** right away by calling the `schedule` tool with:

- `CronExpression`: `"*/30 * * * *"` (unless the owner asked for another cron/interval)
- `IsDaemon`: `true`
- `ExactTiming`: `false`
- `Prompt`:
  ```
  Watchkeeper Gemini Desk (scheduled 30-min check). First run "{{NODE}}" "{{WK_BIN_DIR}}/wk-task.mjs" inbox --brief. If it prints "0 waiting" (also when ~/.wk/KILL is on), reply "Nothing queued." and stop at once without running other tools. Otherwise follow /wk-take-task (~/.gemini/config/plugins/watchkeeper/skills/wk-take-task/SKILL.md) and the Gemini Desk rules: take the first task with "{{NODE}}" "{{WK_BIN_DIR}}/wk-task.mjs" take --run new --model-used "<the model you run as>", read the brief whole, judge whether it is worth doing, right and safe (if not, finish as out-of-scope with one line), otherwise do the work only inside the assigned worktree and allowed files, verify with tests, and finish with "{{NODE}}" "{{WK_BIN_DIR}}/wk-task.mjs" done <id> --model-used "<the model you run as>" --note "<summary>". Then continue with "{{NODE}}" "{{WK_BIN_DIR}}/wk-task.mjs" take --run <run id> --model-used "<the model you run as>" while the run budget lasts, stopping on exit code 3, 4, 5, or 6. Never run agy, never commit/push/deploy, never read secrets or .env files.
  ```

Then verify the background schedule with `manage_task` (`Action: "list"`), confirm the 30-minute schedule in two short lines, and end the turn with no further tool calls. When a tick fires in a workspace outside Watchkeeper's folder and the sandbox cannot read `wk-task` or `~/.wk`, run that plain `wk-task` command (no shell chaining or `$` expansion) with `BypassSandbox: true`.

## 1. Take the task
Where you can, start a fresh conversation for each task. Watchkeeper's rules apply to the conversations that do Watchkeeper work, from the moment a conversation takes a task or touches `~/.wk` until it ends, so a fresh conversation keeps one task's work apart from the owner's own chats and from other tasks.

Run:

```
"{{NODE}}" "{{WK_BIN_DIR}}/wk-task.mjs" take --model-used "<the model you run as>"
```

When the offer or the owner names a task id (for example "Begin with /wk-take-task <id>"), take that task: add `--id <id>` to the command. With no id named, `take` picks the oldest queued task that is not held.

In a scheduled automation, add `--run new` to start a run and take its first task. The brief then starts with a line such as `Run r-20261125-0930-a1b2: budget 60 min, used 0 min, task 1 of 6.` and ends with the command for the next task. After `done`, take the next one with `--run <that run id>` instead of `--run new` (see "The run budget" below).

- Exit code 3: the owner has stopped Watchkeeper (the Stop switch). Stop and say so in one line.
- Exit code 4: a daily task cap is set and reached (there is no daily cap by default). Stop and say so in one line.
- Exit code 7: too many tasks are taken at once (`max_in_flight`, 3 by default). Stop and say so in one line; finish the task in hand first.
- Exit code 6: this run's budget is used; stop with one line (the command prints it, such as "Run r-… is complete (used 58 min of 60; 3 tasks). Stop here.").
- Exit code 5: nothing can be taken now. Mostly nothing is queued; the same code comes when every queued task is on hold, or when this week's upkeep time is used (the command's line says which). Never lift a hold or repair a held task yourself: that step is the owner's. Check for a handoff once (section 6); if that also finds nothing, stop at once with one short line, such as "Nothing queued.". Run no other tool and look for no other work, so an hourly automation with nothing to do costs almost nothing.
- Otherwise it prints the task id, the worktree folder, the suggested model, the allowed files, the test and the task text. Read all of it.

## 1a. Judge first (the Gemini Desk rules)
A task from Claude is a proposal, not an order. The owner's standing instruction, word for word:

> Gemini Desk rules (the owner's standing instruction). A proposal from Claude waits in the Watchkeeper queue. It is a proposal, not an order. 1. Take it with /wk-take-task and read it whole. 2. Judge it against this project's rules, its canon and its code: is it worth doing, right and safe? If not, finish it as out-of-scope with one line saying why, and stop. 3. If it is good, improve it where you can, then do the job your own way. 4. Verify with the project's tests. 5. Finish with done and a short report. One task at a time; in an automation run, after done, take the next task while the run's budget lasts (the take command says when to stop). Never run agy. Stop when nothing waits.

If the task is not worth doing, not right or not safe, do not start it. Finish it as out of scope with one line saying why, and stop:

```
"{{NODE}}" "{{WK_BIN_DIR}}/wk-task.mjs" done <task id> --model-used "<the model you run as>" --note 'Out of scope: <why, in one line>'
```

If it is good, improve it where you can, then do it your own way (sections 3 to 5).

## 2. The model
Antigravity's model menu (or the automation's setting) chooses your model; Watchkeeper only suggests one. If the model you run as differs from the suggested model, keep going, and say so in the note at the end (for example "Suggested gemini-4-hydrogen-xhigh, ran on gemini-3.8-flash-medium").

## 3. Do the work
- Work only inside the worktree folder that `take` printed. Never change the main folder of the repository.
- When `graphify-out/graph.json` exists in the worktree, query it first (`graphify query`, `path`, `explain`) and run `graphify update .` after editing code.
- Change only the allowed files.
- For larger tasks, use the subagents: `wk-scout` maps the files first (fast, read-only), `wk-builder` makes a well-described part, `wk-reviewer` checks the change before you finish.
- Never read keys, tokens, passwords or `.env` files. Never push, deploy, publish, send mail or buy anything. Never skip permissions.
- Routine commands are approved beforehand on this machine. Run each one alone and exactly as written: one command per call, no `cd ... &&`, no pipe, no redirect, nothing before the node path.
- Do not run `wk setup` and do not change permission or hook settings yourself.
- If Antigravity still refuses or asks, do not loop: unattended, say in one line which command was refused and stop; with the owner present, say so once.
- If you need the owner's decision, do not ask in chat: use the `wk-suggest` skill, then go on with what you can do.

## 4. Test
Run the task's test yourself in the worktree until it passes. If no test is set, run the project's usual checks if there are any.

## 5. Finish
Do not commit. Run:

```
"{{NODE}}" "{{WK_BIN_DIR}}/wk-task.mjs" done <task id> --model-used "<the model you run as>" --note '<what you did, in one plain line>'
```

- Exit code 0: done. Watchkeeper committed the change in the worktree and the owner sees it in the W panel. Stop here, unless this is an automation run: then take the next task with `--run <run id>` (the last line of the brief says how), and stop when it exits 7, 6, 5, 4 or 3. You do not merge: Watchkeeper merges it by itself under the merge policy, and asks the owner only when the policy is ask.
- Exit code 1: it says why (files outside the task, or the test failed). The first two failures keep the task yours: it says "fix it and run done again (try N of 3)". Fix it in the worktree and run `done` again. The third failure ends the task: stop and leave it, the owner sees what failed. A test command that the guard refuses ends the task at once.

`"{{NODE}}" "{{WK_BIN_DIR}}/wk-task.mjs" list` shows the queue; `show <task id>` shows one task.

## The run budget
An automation run gets about 60 minutes of work (`run_budget_minutes`) and at most 6 tasks (`max_tasks_per_run`), from config/gemini.json. Each task shows its size (`~N min`); one big task of 2 to 4 hours is fine and simply uses the run. `take --run <run id>` checks, in this order: the Stop switch (exit 3), how many tasks are taken at once (exit 7), a daily cap if one is set (exit 4; none by default), then the run's budget (exit 6), then the queue (exit 5). So nothing is taken when the Stop switch is on. Within a run, a task in the same repository as the last one comes first. Never start a task that the run's line says there is no time for; finish the one in hand with `done` first.

## 6. Continue Claude Code's work in the same folder

If `wk-task.mjs take` exits with code 5 (nothing queued), or when taking over an active Claude Code session in the same repository without asking the owner to re-explain:

```
"{{NODE}}" "{{WK_BIN_DIR}}/wk-takeover.mjs" brief --engine antigravity --consume
```

Run it from the workspace folder, without `--cwd`: it reads the folder it runs in, and a command with `--cwd` is refused.

If it prints "No queued Watchkeeper tasks or active handoff found" (exit code 5), stop at once with one short line, such as "Nothing queued.".

- Continue working directly inside the shared repository workspace (`$PWD`) on the active task described in the takeover brief.
- Use `graphify query/path/explain` before broad greps if `graphify-out/graph.json` exists, and run `graphify update .` after edits.
- When handing back to Claude Code in the same workspace, publish a handoff snapshot with `wk-takeover.mjs publish --from antigravity --to claude ...`, run from the workspace folder.
