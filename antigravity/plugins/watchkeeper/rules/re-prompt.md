---
trigger: always_on
description: Re-Prompt in every conversation. The rp: and raw: prefixes and the Skill Directives protocol.
---

# Re-Prompt and skill directives

Re-Prompt restates a rough prompt as the contract of the protocol rule. It selects specialist skills on demand and adds Graphify context. It honours the Watchkeeper guard and the `~/.wk/KILL` switch.

## Prefixes

- A message that starts with `rp:`, `rp-spec:`, `rp-bug:`, `rp-refactor:` or `rp-concise:` asks for the contract first. When no `[Re-Prompt]` contract came with it, restate it yourself in that mode.
- A message that starts with `raw:`, `rp-raw:` or `:raw ` is final. Take it exactly as typed, with no contract and no skill routing.
- `+skill:<name>` or `@skill:<name>` in a message loads that skill. `-skill:<name>` keeps it out.
- The re-prompt-prefixes rule has the word window, the settings and the modes. Read it when the owner asks how Re-Prompt works.

## Skill directives (`## Skill Directives (Auto-Selected)`)

When a prompt or a hook output contains `## Skill Directives (Auto-Selected)`:
1. **`Load`** (one or two skills): read only the named `SKILL.md` path and apply it. Never bulk-read other skills or browse a skill repository.
2. **`Keep Active`**: continue to follow the loaded skill. Read it again only when you need one of its reference files.
3. **`Unload`**: drop the instructions of a skill that no longer applies to this turn.
4. **Watchkeeper boundaries prevail.** Never override `~/.wk/KILL`, the Watchkeeper path, secret and push restrictions, or the `quarantine` no-tools restriction.
