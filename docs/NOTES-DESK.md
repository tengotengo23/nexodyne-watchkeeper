# The notes desk and priorities

`wk notes` reads the owner's notes page (`NOTES_FOR_MASTER.md` in the project) and sorts its open items. It never writes to the page. State lives in `$WK_HOME/notes/<project key>.json`.

## Items

An item is a top-level list line plus its indented lines. Its id is `N-` plus 10 hex of a hash of the normalized lead (the bold title, or the first 120 characters), so it stays the same across scans and when the item moves to another section. Two items with the same lead get `#2`, `#3` in page order. A checked box, or the Done section, closes it. A changed body marks the item `changed` and keeps its old class as `was`.

Lines inside a code fence (three backticks or three tildes) are not items. An item you reworded keeps its class and state when its first 60 characters stay the same or its words overlap by 0.8 or more; the scan marks it `edited`. A page over 2 MB, or one with NUL bytes, is refused with one plain line and nothing is read or written (`scan` exits 1; `brief` exits 0, because it runs when a tab starts).

## Commands

| Command | What it does |
|---|---|
| `wk notes scan [--file] [--project] [--json] [--quiet]` | read the page |
| `wk notes next [--limit N] [--json]` | open items not yet classed or changed; `suggest:"stale"` after 21 days |
| `wk notes show <id>` | one item in full |
| `wk notes mark <id> --class owner\|doable\|stale [--why] [--task] [--who gemini\|claude] [--done]` | class an item |
| `wk notes list [--class new\|owner\|doable\|stale\|done] [--brief] [--json]` | list |
| `wk notes report [--md]` | counts, owner items, doable items with who has them, stale items once |
| `wk notes brief` | one line (160 characters at most); nothing if no page or nothing open |
| `wk notes check` | exit 0 when no open item is new or changed, else 1 |

Exit codes: 0 done, 1 refused or failed, 2 bad input.

## Priorities

`wk priorities [--project <repo>] [--json]` ranks the top-level folders from local git history, read-only. A session is commits less than 30 minutes apart; its minutes (span plus 15) go to every folder it touched; sessions in the last 7 days count 3x. Score = weighted minutes + files changed in 10 days + half the files changed in 30 days, each file count taken as 60 at most, so one mass change never outvotes time worked. Folders worked on in the last 7 days always stand before the ones that were not, the most time this week first; the rest follow by score. The hours shown are an estimate from commit times ("about 9 h"), not a time sheet. `worklog`, `graphify-out`, `node_modules`, `orchestration`, every hidden folder (a name that starts with a dot) and root files are left out. Folders with no commit for 21 days are marked quiet, never removed.

`wk priorities set <folder> place|park|auto` stores your overrule in `$WK_HOME/priorities.json`. It always wins and shows as "set by you".
