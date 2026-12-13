---
trigger: model_decision
description: Read when the owner asks how Re-Prompt works or why a prompt was or was not rewritten. The rp: modes, the 30 to 80 word window, the raw: bypass, the hookAutoAll switch, and what the literal guard keeps.
---

# Re-Prompt: modes, word window and settings

## Modes

- `rp:` gives the balanced contract. `rp-spec:` gives the deep specification. `rp-bug:` gives a root cause and a fix plan. `rp-refactor:` gives a structure change with a clean diff. `rp-concise:` gives the short contract.

## The word window (owner, 24 Nov and 9 Dec 2026)

- A plain prompt of more than 30 words and at most 80 words is re-prompted without a prefix, in Antigravity and in Claude Code alike.
- A prompt of 30 words or fewer stays exactly as typed. A prompt of more than 80 words is most likely pasted and also stays as typed.
- Chinese and Japanese characters count one word each.
- Slash commands, task reports and text that is already a contract are never re-prompted.
- Settings: `autoRewriteOverWords` (30; 0 turns the rule off) and `autoRewriteMaxWords` (80; 0 removes the upper limit).
- `hookAutoAll` rewrites every prompt. It is an opt-in switch and is off by default.

## What a contract keeps (since 4.1.0)

- The contract has these headings: `## Objective`, `## Target Files/Symbols`, `## Requirements`, `## Constraints & Invariants`, `## Verification Gate`, `## Budget`.
- A fixed check runs after every rewrite. It finds each file path, symbol, flag, number, URL and quoted text of the prompt.
- The check puts back, word for word, each one that the rewrite dropped. They appear under `## Target Files/Symbols` as "Verbatim from the user".
- The hook never replaces the user's message: it adds the contract beside it.
