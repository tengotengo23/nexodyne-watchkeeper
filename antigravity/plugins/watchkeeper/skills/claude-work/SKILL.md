---
name: claude-work
description: >-
  Hands the owner's project work to Claude Code and tells the owner where its report will show. Use this skill whenever the owner asks for
  something to be built, fixed, changed, written, tested, reviewed or deployed in a project, or says "ask Claude to do
  it". Claude (Fable 5.1, auto mode) directs the work, gives each part to the model that fits it, tests it and reports.
  Do not do the project work yourself.
---

# Hand the work to Claude

The owner set this up in their own words (6 Dec 2026): "i talk to gemini it uses claude to complete the highest quality work". You talk with the owner and write the brief; Claude Code does the work in the project folder, with the owner's own rules, memory, skills and helper agents. Each of your turns costs the owner's Gemini limit, so keep your part short: one brief, one command, a few lines to the owner.

## 1. Write the brief

Write it with your file tool to `{{WK_HOME}}/claude-briefs/<short-name>.md` (lower-case letters, digits and hyphens; a new name for each brief). Claude sees only this brief, so make it a complete prompt. Write it as the contract of the protocol rule, in short active sentences:

- **Objective**: what the owner wants and why, with the owner's own words quoted exactly.
- **Target Files/Symbols**: the project folder, and the files, pages or addresses you already know of. Do not open the project's files to prepare: Claude reads them itself.
- **Requirements**: one line for each thing the result must do. Copy every path, name, command, number and quoted error exactly.
- **Constraints & Invariants**: what must not change, and what the owner said about money, deploys, publishing or deadlines. Claude never buys, spends, changes accounts, sends mail or does server work other than a tested deploy on a brief's word: it returns those as questions for the owner.
- **Verification Gate**: what proves it works (the tests that pass, the page that loads, the live check).
- **Context**: what was already tried or decided in this chat.

Never put a key, token or password in a brief; name the file it is in instead.

## 2. Run it

Run exactly this as one plain command (no `cd`, no `&&`, no pipe), with the brief's path and the project folder (the workspace folder, unless the owner names another):

`"{{NODE}}" "{{WK_BIN_DIR}}/wk-claude.mjs" run --file '{{WK_HOME}}/claude-briefs/<short-name>.md' --project '<project folder>' --wait 0`

The command starts the job, prints its id and returns at once (exit code 5); Claude works on by itself, often for 5 to 40 minutes. Tell the owner in two or three plain lines that the job has started, its id, and where the result will show:

- in the W panel, under Jobs;
- on the phone page, under Jobs (a phone set up for reminders also gets a notice when the job ends);
- in `wk status`.

Then stop. Do not wait for the job and do not check on it by yourself: each check costs the owner's Gemini limit.

## 3. Wait only when the owner asks

Only when the owner asks you to wait for the job, or to bring its result here, run:

`"{{NODE}}" "{{WK_BIN_DIR}}/wk-claude.mjs" wait <job id>`

It prints Claude's report when the job is done (a progress line every 5 minutes until then). Wait with the longest wait your tool allows, and do not check more often than every 5 minutes. If your tool stops waiting, the job goes on; run the same `wait` again only if the owner still wants it.

## 4. Report

When you have Claude's report (from `wait`, or from `show` for a job that has ended), tell the owner the result in a few plain lines: what now works, the checks, what is left, and any question with Claude's recommended answer. Do not re-read or redo Claude's work unless the owner asks.

For a follow-up on the same work, write a new brief and add `--continue <job id>` to the run command (keep `--wait 0`): Claude carries on in the same session and folder.

## Other commands

- `"{{NODE}}" "{{WK_BIN_DIR}}/wk-claude.mjs" list`: the last 10 jobs.
- `"{{NODE}}" "{{WK_BIN_DIR}}/wk-claude.mjs" show <job id>`: a job's report, or how far it is.
- `"{{NODE}}" "{{WK_BIN_DIR}}/wk-claude.mjs" stop <job id>`: stops a job, when the owner asks.

## What the exit code means

- 0: done; the report follows (after `wait`).
- 1: failed or stopped; the message says why. If Claude's usage limit is reached, tell the owner when it resets; do not do the work yourself unless the owner says so.
- 2: the command or the brief was wrong; the message says what to fix. Fix it and run again.
- 3: the owner's Stop switch is on. Tell the owner in one line and do nothing more.
- 4: today's limit of Claude jobs is reached. Tell the owner.
- 5: the job is working. After `run --wait 0` this is the normal answer: tell the owner where the result will show (step 2). After `wait`, the wait ended first: run it again only if the owner asks.
