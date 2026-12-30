# Focused checks and task languages

Watchkeeper gives short local advice for coding requests. The shared prompt hook sends no task to a model, reads no project source and never starts tests. Repeated suggestions are suppressed within a session. The existing owner instructions, explicit test requests, stop switch, permissions and required release checks still apply.

## Run a focused check

Use the absolute path of the installed `wk-run` at the Git project root. For example, in a local Watchkeeper checkout on macOS, the installed runner can be used with these commands. Choose one applicable command per invocation.

```sh
"$HOME/.wk/codex-runtime/current/bin/wk-run" --plan node --test
"$HOME/.wk/codex-runtime/current/bin/wk-run" --affected node --test
"$HOME/.wk/codex-runtime/current/bin/wk-run" --affected python3 -m pytest
```

In a checkout without the Mac installation use the absolute path to `bin/wk-run`. The optional preview reports the decision, a bounded list of callers and selected tests. It produces no test evidence. The focused command computes its own current plan. Only run it if the original suite is permitted, including any separate browser or service approval it needs. The complete command can run on fallback.

- `--affected` accepts bare `node --test`, `pytest`, `python -m pytest` and `python3 -m pytest`. Other runners, explicit file lists, release gates and commands with options use ordinary `wk-run` without a selector. The original arguments then pass through unchanged.
- The local delta includes staged, unstaged and non-ignored untracked files. Node's parser handles static module references, simple literal CommonJS calls and erasable TypeScript on compatible Node versions. Python uses its AST. The planner follows reverse imports transitively, includes changed tests, retains tests with uncertain dependencies and handles cycles.
- Missing coverage, custom pytest collection, ignored tests, deletes, config changes, CI, unreadable data, parser failures and size limits can all trigger the full command. A missing project root or active stop switch refuses the focused command. No prior passing test result is reused. Changing the tracked inventory during a successful focused check invalidates it.
- This is a local iteration aid. A static graph can miss runtime side effects, plugins and environment dependencies. Run the original suite when those matter. Never use a subset as proof of full coverage. Committed branch changes need separate checks.
- A bounded report shows diagnostics, counts, the real exit code and a private log path under `.wk/logs`. Review those raw logs locally. They may contain secrets. No source, prompts or dependency graph are saved by the planner.

## Declare additional dependencies

An optional `.wk-impact.json` in the project root can add dependencies and mandatory tests to the inferred graph. Paths are literal, project-relative files. The file contains no executable commands. A change to the contract itself requires the full command.

```json
{
  "depends": {
    "test/export.test.mjs": ["fixtures/columns.csv"],
    "src/format.mjs": ["src/locale.mjs"]
  },
  "always": ["test/invariants.test.mjs"]
}
```

Each key depends on the files listed beside it. A missing path or invalid contract widens the run. Include mandatory tests for each applicable runner. Use a full suite for cross-language dependencies.

## Choose languages per task

Supply a JSON array to `wk-run --language` on standard input, or use the same fields inside `wk-megaprompt.mjs plan`. For example, in a new workspace the first task suggests TypeScript and the second picks Python.

```json
{
  "mode": "solo",
  "tasks": [
    {"id":"dashboard","agent":"codex","kind":"web"},
    {"id":"import","agent":"codex","target":"tools/import.py","after":["dashboard"]}
  ]
}
```

The optional `language` field records an explicit owner choice. Next comes the target extension, followed by the nearest recognised project manifest. A mixed project with no clear match returns a null language. For new work the defaults are TypeScript for `web`, Python for `automation` or `data`, Swift for `ios`, Kotlin for `android`, Go for `service` and Rust for `systems`. Use `existing` to avoid guessing. A choice supplies guidance only. No language, compiler or package is installed, and no migration is implied.
