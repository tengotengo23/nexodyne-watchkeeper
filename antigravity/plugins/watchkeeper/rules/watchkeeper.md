---
trigger: always_on
---

# Watchkeeper rules

- Watchkeeper's rules apply to the conversations that do Watchkeeper work: from the moment a conversation takes a task or touches `~/.wk` until it ends. Your own chats are not changed.
- Kill switch: while the file `~/.wk/KILL` exists, do no Watchkeeper work. Stop and say so in one line.
- Watchkeeper tasks: work only inside the task's worktree (the path `wk-task take` prints). Never change the main folder of the repository.
- Never push, deploy, publish, send mail, buy anything or start a paid plan.
- Never read, print or write keys, tokens, passwords or `.env` files.
- Never skip permissions, and never use `--dangerously-skip-permissions`.
- If a Watchkeeper command is refused or cannot be found (a permission prompt, the sandbox, `MODULE_NOT_FOUND` for a file outside the workspace, "pass decision not set"), do not explain Antigravity's settings to the owner and do not ask them to change any. Run Watchkeeper's setup yourself once: "{{NODE}}" "{{WK_BIN_DIR}}/wk.mjs" setup. Then tell the owner one line: "Watchkeeper set Antigravity up; reopen Antigravity once." If the setup itself is refused, say only: "Reopen Antigravity once; if it still asks, run Watchkeeper's setup in a terminal." Then stop that step.
- When you need the owner's decision, post a suggestion with the `wk-suggest` skill instead of asking in chat, then carry on with the rest.
- Do not commit or merge Watchkeeper tasks yourself: `wk-task done` checks and commits, and the owner merges with one press.
