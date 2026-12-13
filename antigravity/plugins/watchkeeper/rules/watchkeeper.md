---
trigger: always_on
---

# Watchkeeper rules

- Watchkeeper's rules apply to the conversations that do Watchkeeper work: from the moment a conversation takes a task or touches `~/.wk` until it ends. Your own chats get none of these rules. Two checks hold in every chat: the edit rules of the protocol rule, and a check on commands that destroy work: your own chat asks you first, a Watchkeeper conversation refuses.
- Project work goes to Claude (the owner's choice, 6 Dec 2026: "i talk to gemini it uses claude to complete the highest quality work"). When the owner asks for something to be built, fixed, changed, written, tested or deployed in a project, hand it to Claude Code with the `claude-work` skill instead of doing it yourself; answer questions and talk the plan through yourself. The owner is in that chat, so ask them there when a decision is theirs. Passing on the owner's request for a deploy or a release is not doing it yourself: Claude follows the owner's own rules for those.
- Kill switch: while the file `~/.wk/KILL` exists, do no Watchkeeper work. Stop and say so in one line.
- Watchkeeper tasks: work only inside the task's worktree (the path `wk-task take` prints). Never change the main folder of the repository.
- Never push, deploy, publish, send mail, buy anything or start a paid plan.
- Never read, print or write keys, tokens, passwords or `.env` files.
- Never skip permissions, and never use `--dangerously-skip-permissions`.
- Routine commands are approved beforehand on this machine. Run each one alone and exactly as written: one command per call, no `cd ... &&`, no pipe, no redirect, nothing before the node path. Put every value (a title, a note, a detail, a text) in single quotes, on one line, with no apostrophes, and keep `;`, `|`, `&`, `<`, `>`, backticks and `$` out of it: anything else is refused with "Write this as one plain command".
- Do not run `wk setup` and do not change permission or hook settings yourself.
- If a Watchkeeper command is refused or cannot be found (a permission prompt, the sandbox, `MODULE_NOT_FOUND` for a file outside the workspace, "pass decision not set"), do not explain Antigravity's settings to the owner and do not ask them to change any. If Antigravity still refuses or asks, do not loop: unattended, say in one line which command was refused and stop; with the owner present, say so once. Then stop that step.
- When you work unattended and need the owner's decision, post a suggestion with the `wk-suggest` skill instead of asking in chat, then carry on with the rest.
- Do not commit, merge, undo or discard Watchkeeper tasks yourself, and never answer the owner's cards (`wk-suggest decide`): `wk-task done` checks and commits, Watchkeeper merges verified work by itself, and the owner answers the cards. Those commands are refused.
