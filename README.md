# Watchkeeper · v4.2.0

**See what your coding agents changed, which tests ran and what needs your decision.**

Watchkeeper is an open-source toolkit for Claude Code and Gemini in Antigravity. Its **W panel** brings sessions, tasks and approvals into your editor. The plugins help you write a clear brief, trace the affected code and check the result. You can also run focused tests from the terminal without opening an AI chat.

[Download the latest release](https://github.com/tengotengo23/nexodyne-watchkeeper/releases/latest) · [Install](#install) · [Command guide](#the-wk-command-family) · [Privacy and costs](#what-it-reads-writes-and-sends) · [Website](https://nexodyne.org/watchkeeper/)

| I want to… | Start here |
| --- | --- |
| See which chats are active and where someone needs my input | [W panel](#what-the-panel-does) |
| Give an agent a better brief and find the code it needs | [Re-Prompt, Graphify and skills](#try-a-first-task) |
| See which tests a change affects before I run them | [Local runner](#focused-tests) |
| Choose a language for each part of a project | [Task languages](#choose-a-language-per-task) |
| Pass work to another chat and check what came back | [Tasks and handoffs](#tasks-and-handoffs) |
| Understand what an agent can do and how to stop it | [Plugin controls](#what-the-plugin-does) |

## Install

Choose the part you need. For chat commands, install the plugin for your client. For a visual overview, add the panel. For focused tests and language suggestions, [use a local checkout](#terminal-and-local-development). Check the [requirements](#requirements) first.

### Claude Code

In Claude Code, run these two commands, one at a time.

```text
/plugin marketplace add tengotengo23/nexodyne-watchkeeper
/plugin install watchkeeper@nexodyne
```

Open a new session in your project. Type `/wk` for an overview, then `/wk features` to see what's enabled. If your client groups plugin commands by name, select `/watchkeeper:wk` from its slash menu.

### Gemini in Antigravity

Download `watchkeeper-antigravity-<version>.zip` from [Releases](https://github.com/tengotengo23/nexodyne-watchkeeper/releases/latest) and unzip it. In Antigravity, open **Plugins Manager → Install from local directory** and select the extracted **watchkeeper** folder. Reopen Antigravity. The archive includes the plugin's tools and hooks.

### Editor panel

Download `watchkeeper-panel-<version>.vsix` from the [same release](https://github.com/tengotengo23/nexodyne-watchkeeper/releases/latest). In VS Code, Antigravity IDE, Cursor, Windsurf or VSCodium, open **Extensions → … → Install from VSIX…**. Choose the file and click **W** in the Activity Bar. The panel can show recent Claude sessions on its own.

### Terminal and local development

Clone once. Run the examples below from the root of **the Git project you're working on**. Set `WK` again in each new terminal, or point it at an existing Watchkeeper checkout.

```sh
git clone https://github.com/tengotengo23/nexodyne-watchkeeper.git "$HOME/Projects/watchkeeper"
WK="$HOME/Projects/watchkeeper"
node "$WK/bin/wk.mjs" features
```

For the terminal equivalent of `/wk help`, use `node "$WK/bin/wk.mjs" help`. To load the clone directly in Claude Code, start it with `claude --plugin-dir "$WK"`.

### Requirements

Use Node.js 20 or later, Python 3.9 or later and Git on your path. The runner uses Bash. The panel needs a VS Code 1.90+ compatible editor. Use a plugin-capable client for chat commands. Some optional features install additional tools, including Graphify.

macOS is the tested platform. The signed background updater and several scheduled jobs use macOS launchd. Linux and Windows support varies by feature.

### Optional setup

Preview the integrations before you enable them.

```text
/wk setup --keep --dry-run
```

If the preview looks right, run `/wk setup --keep`. It keeps your Antigravity autonomy settings while configuring available integrations, including session hooks, Graphify, the skill library, scheduled checks, updates and the panel. Reopen your editor and check `/wk features`.

> **Check your permissions first.** Plain `/wk setup` and `/wk setup --full` can enable Turbo, reduce review prompts, disable sandboxing and allow access outside the workspace. Use `--keep` to preserve your current choices.

## Try a first task

Suppose your CSV export repeats the header when you export more than one page. With [Re-Prompt](commands/re-prompt.md) enabled, try this in your project chat.

```text
rp-bug: Exporting two pages adds a second header. Keep the column order.
Find the cause and propose a regression test before editing anything.
```

1. **Clarify the request.** Re-Prompt helps turn rough notes into a brief. Check that the agent kept the column order constraint and understood when to stop. Other modes include `rp:`, `rp-spec:`, `rp-refactor:` and `rp-concise:`. Use `raw:` or `rp-raw:` to skip rewriting. Safety checks still apply.
2. **Find the callers.** With Graphify installed, run `/wk graph` in your project. If your function is called `writeHeader`, try `/wk graph inspect writeHeader`. Run `/wk graph open` to explore the map. Verify the matches in source.
3. **Bring in just the relevant skills.** The Skill Vault suggests instructions for this task. Use `+skill:<name>` to request one or `-skill:<name>` to exclude one. Run `/wk sync` to refresh the approved skill index and graph.
4. **Agree on a check.** For two pages with three rows each, expect one header followed by six rows in order. Once you approve the change, ask the agent to add that test, fix the bug and report which checks ran.

## Focused tests

During an edit, ask Watchkeeper which tests depend on the files you changed. Run the first command to **preview** a Node test plan. The second runs a fresh plan. Use the third for a Python project with pytest.

```sh
"$WK/bin/wk-run" --plan node --test
"$WK/bin/wk-run" --affected node --test
"$WK/bin/wk-run" --affected python3 -m pytest
```

Watchkeeper looks at staged, unstaged and non-ignored untracked files. It follows imports back to callers, includes changed tests and keeps tests with uncertain dependencies. **A config change, deletion or gap in the map can trigger the full suite.** The report gives a short diagnostic, exit code and path to the full log under `.wk/logs/`. A preview records no test evidence.

For a dependency the imports can't show, such as a CSV fixture, add a `.wk-impact.json` file at the project root. Replace these paths with real files in your project.

```json
{
  "depends": { "test/export.test.mjs": ["fixtures/columns.csv"] },
  "always": ["test/invariants.test.mjs"]
}
```

For test selection, use bare `node --test`, `pytest`, `python -m pytest` or `python3 -m pytest`. For other runners, flags or named files, omit `--affected`. Run the full suite before release, after committing or when runtime behaviour could escape the import map. [See how selection and fallback work](docs/IMPACT.md).

## Choose a language per task

Give the planner a list of tasks. In a new workspace, this example suggests Python for the importer and Swift for the iOS app.

```sh
printf '%s\n' '[{"target":"tools/load.py"},{"kind":"ios"}]' | "$WK/bin/wk-run" --language
```

An explicit `language` takes priority, then the target extension, then a nearby project manifest. Ambiguous projects can return no choice. For new work the defaults are TypeScript for web, Python for automation and data, Swift for iOS, Kotlin for Android, Go for services and Rust for systems. Use `"kind": "existing"` to avoid a guess.

These are recommendations. The planner leaves your code and toolchain alone. [Plan a sequence of tasks](docs/IMPACT.md#choose-languages-per-task) by piping a plan into `node "$WK/bin/wk-megaprompt.mjs" plan`. Choose `solo` for one agent or `trio` for Codex, Claude Code and Gemini. The offline planner puts prerequisites first, groups steps that share skills and suggests languages. You still need to assign the work in the clients.

## What the panel does

Open **W** or press **⌘⌥W** on macOS or **Ctrl+Alt+W** elsewhere, outside a text field. Add **Shift** to maximise the view. Use **⌘⌥R** or **Ctrl+Alt+R** for Re-Prompt.

| In the panel | What you can do |
| --- | --- |
| Sessions and workers | Find a recent chat by project, check its model, activity and estimated context size, inspect subagents, archive or reopen sessions. |
| Waiting for you | Read a proposal or question, see the recommended answer, reply or leave it for later. |
| Projects and jobs | Check area locks, follow a job, send a reply or stop it. Inspect the task queue and handoffs. |
| Graph and Skills Library | Explore project relationships, review skill suggestions, sync skills and reuse verified snippets. |
| Usage and spend | Check the weekly pace, recent costs and when usage was last measured. |
| Maintenance | Review extension recommendations, scan for stalled work, check updates and signed news, or pause unattended work. |

Click **Refresh** to check for changes immediately. Some cards require a plugin, a configured project or an earlier run that recorded data.

## Tasks and handoffs

**Queue one job.** From your Git project, type `/wk task "Add a regression test for duplicate CSV headers"`. This writes a task to the queue. It doesn't start an agent. In a fresh chat, use `/wk take-task` or `/wk-take-task` to pick it up.

**Set boundaries before assigning code.** For a task with an explicit file list and test, use this terminal example in place of the short command. Adjust the paths to match your project.

```sh
node "$WK/bin/wk-task.mjs" add --repo "$PWD" --from owner --merge ask \
  --title "Fix the duplicate CSV header and cover two pages" \
  --allow 'src/export.mjs' --allow 'test/export.test.mjs' \
  --test 'node --test test/export.test.mjs'
```

**Review the result.** The worker uses a separate Git worktree. At completion Watchkeeper checks the changed paths and runs the specified test. The example sets `--merge ask`, so you decide whether to merge. **With the default policy, a passing task can merge automatically into your local branch.** A task without a test can merge after review or a waiting period. Legal work requires explicit approval. Check the diff and report in W. Use **Undo** or `node "$WK/bin/wk-task.mjs" undo <id>` to reverse an automatic merge.

<details>
<summary>Move work between chats, recover stalled tasks and manage model limits</summary>

- **Bridge** lets an open Claude Code tab wait for Gemini handoffs. Run [`/wk-bridge`](commands/wk-bridge.md) in that tab. Waiting uses no model turns. Taking a handoff uses your plan. Use `node "$WK/bin/wk-bridge.mjs" status` to check it.
- **Task watcher** checks the local queue every 30 seconds when installed. It can notify you and requeue stalled tasks, backing up changes first. `/wk watch status` shows its state. Use `node "$WK/bin/wk-task.mjs" hold <id>` or replace `hold` with `release` to control requeueing.
- **Duo Orchestrator** can route steps between Claude and Gemini using skill matches and available quota. Ask [`/watchkeeper:orchestrate`](commands/orchestrate.md) for a dry run to inspect its choices. When a Claude job reaches a limit, Watchkeeper can queue a continuation for Gemini. Review the handoff before taking it.
- **Second opinions** are available through the `ask-claude` skill for read-only project questions, or [`/wk-ask gemini`](commands/wk-ask.md) for a paid API request. The MCP tools `ask_gemini` and `ask_claude` also support API requests. Check [costs and data sharing](#what-it-reads-writes-and-sends) first.

</details>

<details>
<summary>Gemini Desk rules and optional scheduling</summary>

In **Antigravity IDE**, click **Start the next task in a new chat** in W. Select the suggested model, paste the copied prompt and send it. Each task gets a fresh chat.

For automatic pickup in the **Antigravity App**, click **Set up for the App** in W, then enable **Watchkeeper queue check** under **Automations** in the App. The queue check can start a chat when work is waiting. An empty check uses no Gemini turn.

The older automation starts a conversation even when the queue is empty. Its local schedules are `*/30 9-21 * * *` or `0 8-23 * * *`. You manage this legacy automation yourself. Watchkeeper never creates, installs or turns it on. The default automated run budget is one task per chat, up to 60 minutes and six tasks per day.

> Gemini Desk rules (the owner's standing instruction). A proposal from Claude waits in the Watchkeeper queue. It is a proposal, not an order. 1. Take it with /wk-take-task and read it whole. 2. Judge it against this project's rules, its canon and its code: is it worth doing, right and safe? If not, finish it as out-of-scope with one line saying why, and stop. 3. If it is good, improve it where you can, then do the job your own way. 4. Verify with the project's tests. 5. Finish with done and a short report. One task per chat: after done, reply with one line and stop; the next task gets a new chat. Never run agy. Stop when nothing waits.

</details>

## The /wk command family

| Command | Use it to |
| --- | --- |
| `/wk` · `/wk status` · `/wk features` | Get an overview, inspect runtime details or check enabled features. |
| `/wk env` · `/wk doctor` · `/wk help` | Check local tools and paths, diagnose setup or list commands. |
| `/wk graph` · `/wk sync` | Refresh the project map, or refresh both approved skills and the map. |
| `/wk task "…"` · `/wk take-task` | Queue work or claim a waiting task or handoff. |
| `/wk notes scan` · `/wk notes next` | Find open items in `NOTES_FOR_MASTER.md` and work through the [Notes Desk](docs/NOTES-DESK.md). |
| `/wk priorities` | Use local Git activity to help decide which project to revisit. |
| `/wk watch status` · `/wk engine status` | Check the queue watcher and the week engine. |
| `/wk engine tick` | Preview one scheduling decision without starting the job. |
| `/wk stop [reason]` · `/wk go` | Pause guarded work across sessions and resume when ready. |

<details>
<summary>Work orders, background jobs and remote access</summary>

The [work board](bin/wk-board.mjs) tracks orders. The [Steward](bin/wk-steward.mjs) can visit configured projects and suggest work for review. Its scheduled model calls use your plan. The [week engine](commands/wk.md) looks for eligible orders and queued tasks while its owning tab is open. Start in practice mode. Live execution requires separate approval. Use `/wk engine stop` to stop the engine and running jobs. Closing a tab can leave an existing job running.

The optional [phone interface](docs/REMOTE.md) needs a companion server, which isn't included in this repository. Review the deployment requirements before enabling it.

</details>

## What the plugin does

Watchkeeper's **Bedrock** rules ask agents to check evidence, consider existing open-source tools, follow the graph and load skills as needed. Claude Code hooks check work at four points.

1. **At the start**, load a short project summary when supported worklog and notes files exist.
2. **Before a tool runs**, check protected paths, possible secrets, destructive Git commands, placeholder edits and unnecessary whole-file rewrites. The default policy also gates outgoing mail, releases, purchases and payment changes.
3. **After a shell command**, record recognised test results in `.wk/evidence/`. Check `.wk/blocked.log` for the reason a tool was refused.
4. **Before the agent finishes**, flag claims that lack fresh test evidence or follow a failure. A passing test covers only what it exercised.

Scout, builder and reviewer agents divide investigation, edits and review. The quarantine agent can read untrusted material without tool access. Hook coverage depends on the client and enabled integrations. Treat these checks as safeguards and keep your normal code review and access controls.

**To pause**, use `/wk stop` or the panel switch. Watchkeeper checks `~/.wk/KILL` across sessions. Inspect running work separately. Resuming with `/wk go` won't undo changes made before the pause.

## What it reads, writes and sends

| Feature | Data and cost |
| --- | --- |
| Local dashboard and hooks | Read session records, task state, project notes, Git status and tool calls. Watchkeeper stores state, worktrees and handoffs under `~/.wk/` and project logs under `.wk/`. Setup can change client settings and install background jobs. Check `~/.wk/backups/` for settings backups. |
| Code graph and focused tests | Inspect local files and dependencies. The focused planner makes its selection locally. The tests themselves can use services or credentials according to your project. Keep raw logs private. |
| Updates, skills and extension radar | Fetch release information and signed news from Nexodyne, release tags from GitHub and recommendations from external catalogues. Review suggested extensions before installing them. |
| Chats and jobs | Your coding client sends prompts and context to its provider. Jobs, reviews, continuations and scheduled model calls can consume your plan. `/watchkeeper:spend` covers recorded headless Claude runs, excluding interactive sessions. `/watchkeeper:optimise` suggests settings to reduce token use. |
| API drive | Optional requests send the task and files you select to Google or Anthropic using your own paid keys. Manage keys in **W → API keys** on macOS. Review caps in `~/.wk/api-drive.json`. Provider charges are separate from chat plans. |
| Optional integrations | A configured phone link exchanges data with your server. The optional business snapshot can read Stripe totals with a restricted key. |

See the [data contract](docs/DATA-CONTRACT.md) for the local formats. Keep keys out of prompts, command arguments and Git. Share only files you have permission to send. Use provider billing controls as well as local caps.

## Settings

In your editor's settings, search for `watchkeeper`.

| Setting | Default | Purpose |
| --- | --- | --- |
| `watchkeeper.preferredLocation` | `sidebar` | Choose `sidebar`, `editor`, `editor-maximized` or `studio`. |
| `watchkeeper.openOnStartup` | `false` | Open an editor view at startup. |
| `watchkeeper.autoTakeTasks` | `false` | Let the editor take queued tasks with Gemini. Review the provider and costs first. |
| `watchkeeper.pluginPath` | Auto | Detect `~/Projects/watchkeeper` or a marketplace install, or point to a specific copy. |
| `watchkeeper.claudeDir` | `~/.claude` | Locate Claude sessions. |
| `watchkeeper.dataDir` | `~/.wk` | Locate Watchkeeper state. |
| `watchkeeper.orchestrationDir` | Workspace | Locate project area locks. |

<details>
<summary>Policy, skill discovery and session continuity</summary>

A project can extend the deny and test lists in `.wk/gates.json`. It cannot loosen the plugin policy. The default policy includes no standing approvals. After reviewing the policy, use `node "$WK/bin/wk-pin.mjs"` to pin it. A changed pin blocks sensitive operations until you review the change and pin again. Updates can change the shipped policy.

On macOS, the skill sync job checks GitHub daily and rebuilds the local index. The extension radar recommends tools. For either job, run `node "$WK/bin/wk-skill-sync.mjs" status` or `node "$WK/bin/wk-radar.mjs" status`. Replace `status` with `pause` or `resume` to control it.

When context is running low, the optional handoff hooks ask for a continuation note. Check the note before clearing your chat. The next session in that folder can pick up from it. Preview the hooks with `node "$WK/bin/wk-handoff.mjs" install`.

</details>

## Updates

- **Claude Code** — enable auto-update under `/plugin` → **Marketplaces → nexodyne**. To update manually, run `claude plugin marketplace update nexodyne` and then `claude plugin update watchkeeper@nexodyne` in a terminal.
- **Panel and Antigravity archive** — install the new VSIX or unzipped plugin from [Releases](https://github.com/tengotengo23/nexodyne-watchkeeper/releases/latest) and reopen the editor.
- **Clean Git clone on macOS** — preview with `node "$WK/bin/wk-update.mjs" check --dry-run`. Use `node "$WK/bin/wk-update.mjs" install --follower` to enable background updates and `node "$WK/bin/wk-update.mjs" status` to check them. The updater leaves local edits and private commits in place.

The public clone updater verifies signed release metadata and checks the files in the release tag against the signed tree. Compare the release key fingerprint printed on first install with this one.

```text
ae6a:87a7:3beb:9deb:6cc2:fd23:6554:fb7e:a0b5:62dd:24ce:6cd6:3956:8f20:277d:ab6c
```

## Troubleshooting

- **No `/wk` command?** Open a new session, check the plugin menu and try the namespaced command. From a clone, run `node "$WK/bin/wk.mjs" env`.
- **W shows no jobs or an old usage figure?** Check `watchkeeper.pluginPath` and refresh. Some usage figures come from the last recorded job and may be empty on a new install.
- **A task is waiting?** Check `/wk status`, the Stop switch, task holds and the target chat. A queued task needs a worker to take it.
- **A test ran more than expected?** Read the reason in `--plan`. A full run is the conservative choice when Watchkeeper cannot trace the impact.

[Report an issue](https://github.com/tengotengo23/nexodyne-watchkeeper/issues) with your version, client, steps and a redacted error message. Remove keys, private paths and chat content.

## Tests

For contributors, run the relevant suites from the Watchkeeper checkout with a temporary `HOME` and `WK_HOME`. In a fresh terminal, set `WK` to your checkout as [shown above](#terminal-and-local-development). Close the terminal when you're done.

```sh
cd "$WK"
export HOME="$(mktemp -d)"
export WK_HOME="$HOME/.wk"
node test/run.mjs
node --test test/*.test.mjs
python3 tests/verify_watchkeeper_v2.py
python3 -m unittest discover -s reprompt/tests -v
(cd panel && npm test)
```

## Uninstall

1. Stop active jobs and review unmerged work. Disable any automations you enabled in the client.
2. Remove saved API keys using the panel. Before removing a clone, run `node "$WK/bin/wk-update.mjs" uninstall` for the updater. Use the same `uninstall` action for `wk-watch.mjs`, `wk-skill-sync.mjs`, `wk-radar.mjs` or `wk-remote.mjs` if installed. Revoke any remote access you configured.
3. In Claude Code, run `/plugin uninstall watchkeeper@nexodyne`. Remove the marketplace with `/plugin marketplace remove nexodyne` if unused. For a local clone, stop passing `--plugin-dir`. Remove the Antigravity plugin in Plugins Manager and the panel under **Extensions → Watchkeeper → Uninstall**.
4. Back up any worktrees, handoffs and logs you want to keep before removing local Watchkeeper data.

## Licence and trademarks

[MIT License](LICENSE) · Copyright © 2026 Nexodyne Limited.

Watchkeeper is an independent Nexodyne project. Anthropic and Google do not endorse it. Claude and Claude Code are trademarks of Anthropic, PBC. Gemini and Antigravity are trademarks of Google LLC.
