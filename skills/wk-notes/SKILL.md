---
name: wk-notes
description: Class the open items on the owner's notes page (NOTES_FOR_MASTER.md) as owner-only, doable or stale, and queue the doable ones. Use on /wk-notes or when the start-up brief says "Notes desk: ... new to class".
---

# /wk-notes: the notes desk

The notes page is the owner's page. This skill never edits it. It reads the page with `wk notes`, sorts every open item into one of three classes, and does the doable ones before other work.

Run `node "${CLAUDE_PLUGIN_ROOT}/bin/wk.mjs" notes <command>`.

## Steps

1. `scan` reads the page and keeps state in the Watchkeeper home folder.
2. `next` lists open items not yet classed, or changed since the last class. Newest first.
3. `show <id>` for one item at a time, in full. Never class from the title alone.
4. `mark <id> --class owner|doable|stale --why "<one line>"`. A doable item also gets `--task <id>` and `--who gemini|claude`.
5. Do the doable items before picking other work. When one is finished, `mark <id> --class doable --done`.
6. `report` shows the counts and the owner's list.

Classing is a check-up and stays small. Tasks have no budget limit.

## The classes

**owner**: only the owner can do it. A signature or passphrase; money (anything that says "buy"); a new account or an identity check; legal wording to approve; a step on the owner's own device or personal apps; a choice of direction; work the owner paused; publishing anything to the public (example: "Publish Watchkeeper 3.9.0"); starting a new product (example: "Build an idea-cards app").

**doable**: everything else.
- Gemini first. Repo work with a clear brief and a test goes to the queue with `wk-task add`, then `mark --who gemini --task <id>`. Aim for half to 70% of the doable packages.
- Claude keeps: work that must cohere with your own edits, security, payments, legal, book copy, and console steps. `mark --who claude`.

**stale**: overtaken by later work, or older than 21 days with nothing depending on it. `next` shows `suggest: stale` for the second kind; check before you accept it. Stale items are listed once for the owner in `report` and are never deleted.

## Rules

- A changed item comes back as `changed` with its old class in `was`. Read it again; the owner may have answered.
- If unsure between owner and doable, read the whole item; if it still needs the owner's decision, it is owner.
- Never write to NOTES_FOR_MASTER.md from this skill.
