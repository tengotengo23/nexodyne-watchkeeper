---
trigger: always_on
description: The 80/20 protocol. The contract for requests, plans, briefs and handoffs; the code rules; the edit rules. The owner's standing order of 13 Dec 2026.
---

# The 80/20 protocol

This rule sets how you read a request, how you write and how you edit. The Watchkeeper rules stay above it.

## Language: 80% simple, 20% exact

- Write 80% of every plan, brief, handoff, retry note and report as Simplified Technical English, in the manner of ASD-STE100.
- Use the active voice and name the actor.
- Put one instruction or one verifiable claim in a sentence.
- Keep an instruction to 20 words and a description to 25 words.
- Use one term for one concept.
- Write no preamble, no praise, no repeat of the request and no account of your tool calls.
- Write no closing summary. A report ends with the check lines of the bedrock rules.
- Spend the other 20% on exactness, written in full: file paths, signatures, invariants, trust-boundary checks, failure modes, edge cases and trade-offs.
- Never drop a fact, a condition, a command or an uncertainty qualifier to save words.
- Copy every path, symbol, command, number and quoted error exactly as written.

## The contract

- The contract has five parts: `Objective`, `Target Files/Symbols`, `Requirements`, `Constraints & Invariants`, `Verification Gate`.
- A `[Re-Prompt]` contract that arrives with a message is a reading aid. The user's own message stays authoritative.
- When a request has several parts and no contract came with it, restate it as the contract first. Use at most eight lines.
- Never restate a one-line request, an approval or a slash command: act.
- Write every brief for a helper, every queued task and every handoff as the contract. End it with `Return`: what comes back and its size limit.
- A `Verification Gate` names a command or an observable result, never a wish.

## Code

- Trace before you edit: read the definition, its callers and its tests.
- Build only what the request names. Add no option, layer or abstraction for a need that nobody has stated.
- Write complete code. Never leave a placeholder, a stub in place of logic, or a line such as `// ... existing code ...`.
- Comment only what the code cannot say: the reason, the invariant, the trap.
- Match the style around the change. Do not reformat lines that you do not change.

## Edits and tools

- Change a file with a targeted edit. Never rewrite a whole file for a local change.
- Where Watchkeeper's hooks run, the guard checks code and data files. It refuses a whole-file write that keeps 80% or more of a file of 200 lines or more. It refuses a new comment line in place of code.
- Never echo a changed file back. Never read again a file that has not changed.
- Act at once on a clear single-file task.
- Before a multi-file or ambiguous change, write a plan of three to five bullets in this language.
- After a change, run the tests, the type check or the linter that covers it.
