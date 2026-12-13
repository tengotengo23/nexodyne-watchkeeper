"""P2-356: the 80/20 contract. New headings, the literal guard, and the old headings still read as a contract."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "reprompt" / "server"))
sys.path.insert(0, str(ROOT / "reprompt" / "scripts"))
sys.path.insert(0, str(ROOT))

from reprompt_engine import (  # noqa: E402
    _LIT_MAX,
    _LIT_PATTERNS,
    _LIT_SCAN_MAX,
    RePromptStore,
    _cap_first,
    build_system_prompt,
    ensure_skills_section,
    extract_literals,
    guard_literals,
    offline_rewrite,
    rewrite_with_provider,
    ste_report,
)
from prompt_prefix import INJECT_CAP_CHARS, cap_injected, is_loop_text  # noqa: E402
from skill_router import inject_skill_directives  # noqa: E402

MESSY = (
    'fix the getUser() bug in src/api/users.py, it throws "TypeError: undefined is not a function" when id is 0, '
    "use --force only if .env has DEBUG_MODE, keep under 200ms and dont touch tests/test_users.py, version v2.3.1"
)
MESSY_LITERALS = [
    "getUser()", "src/api/users.py", "TypeError: undefined is not a function", "0", "--force", ".env",
    "DEBUG_MODE", "200ms", "tests/test_users.py", "v2.3.1",
]
ORDER = ["## Objective", "## Target Files/Symbols", "## Requirements", "## Constraints & Invariants", "## Verification Gate", "## Budget"]


class ContractShape(unittest.TestCase):
    def test_offline_contract_has_the_six_headings_in_order(self) -> None:
        text = offline_rewrite(MESSY, target="claude_code", mode="balanced")["rewritten_prompt"]
        places = [text.find(h) for h in ORDER]
        self.assertTrue(all(p >= 0 for p in places), places)
        self.assertEqual(places, sorted(places))
        for old in ("## Goal", "## Context & Scope", "## Constraints & Edge Cases"):
            self.assertNotIn(old, text)

    def test_concise_contract_keeps_objective_requirements_and_the_gate(self) -> None:
        text = offline_rewrite("fix the login bug. add a test.", mode="concise")["rewritten_prompt"]
        for h in ("## Objective", "## Requirements", "## Verification Gate"):
            self.assertIn(h, text)
        self.assertNotIn("## Constraints & Invariants", text)

    def test_no_target_named_says_so(self) -> None:
        text = offline_rewrite("make the sign up page a little friendlier for new people", mode="balanced")["rewritten_prompt"]
        self.assertIn("None named: locate them before editing.", text)

    def test_system_prompt_carries_the_two_new_rules(self) -> None:
        sp = build_system_prompt("claude_code", "balanced")
        for needle in ("80/20 FORM", "LITERALS", "`## Verification Gate`", "`## Target Files/Symbols`", "at most 20 words"):
            self.assertIn(needle, sp)
        self.assertNotIn("`## Goal`", sp)

    def test_fixed_template_sentences_keep_the_20_word_limit(self) -> None:
        text = offline_rewrite("tidy it", mode="detailed", refinement="edge_cases")["rewritten_prompt"]
        rep = ste_report(text.split("## Budget")[0])
        self.assertGreater(rep["sentences"], 5)
        self.assertEqual(rep["over_20_words"], 0, rep)


class Literals(unittest.TestCase):
    def test_extract_finds_paths_symbols_flags_numbers_and_quotes(self) -> None:
        found = extract_literals(MESSY)
        for lit in MESSY_LITERALS:
            self.assertIn(lit, found)
        self.assertEqual(len(found), len(set(found)))

    def test_extract_ignores_plain_prose(self) -> None:
        self.assertEqual(extract_literals("please make the page nicer, e.g. for new people, and keep it short"), [])

    def test_extract_keeps_urls_env_and_error_codes(self) -> None:
        found = extract_literals("open https://example.com/a/b?x=1, read $HOME_DIR, fix ENOENT and TS2345 in `npm run build`")
        for lit in ("https://example.com/a/b?x=1", "$HOME_DIR", "ENOENT", "TS2345", "npm run build"):
            self.assertIn(lit, found)

    def test_guard_restores_each_dropped_literal_straight_after_the_objective(self) -> None:
        # Review S5: this test pinned the block "before the Budget", at the end. The hooks cut a long rewrite at 4,000
        # characters, so the end is the one place a restored literal can be lost again. It now follows the Objective.
        thin = "## Objective\nFix the user bug.\n\n## Requirements\n- Fix it.\n\n## Budget\n- S: one file."
        g = guard_literals(MESSY, thin)
        self.assertEqual(sorted(g["restored"]), sorted(MESSY_LITERALS))
        for lit in MESSY_LITERALS:
            self.assertIn(lit, g["text"])
        places = [g["text"].find(h) for h in ("## Objective", "## Target Files/Symbols", "## Requirements", "## Budget")]
        self.assertEqual(places, sorted(places))
        self.assertNotIn(-1, places)
        self.assertIn("Verbatim from the user (keep exactly):", g["text"])

    def test_a_restored_literal_outlives_the_hooks_cut_of_a_long_rewrite(self) -> None:
        body = "\n".join(f"- Requirement {i}: say one plain thing about the work in a full line." for i in range(1, 121))
        long = f"## Objective\nFix the retry.\n\n## Requirements\n{body}\n\n## Verification Gate\n- Run the tests.\n\n## Budget\n- S."
        g = guard_literals("fix src/app.js so it retries 250 times, keep --force", long)
        self.assertEqual(g["restored"], ["src/app.js", "250", "--force"])
        self.assertGreater(len(g["text"]), INJECT_CAP_CHARS)
        cut = cap_injected(g["text"])
        self.assertIn("[... cut at 4,000 characters", cut)
        for lit in ("`src/app.js`", "`250`", "`--force`"):
            self.assertIn(lit, cut)
        self.assertNotIn("## Budget", cut)                          # the end is what the cut takes

    def test_the_block_keeps_the_heading_order_without_a_budget_and_leads_a_text_without_headings(self) -> None:
        concise = "## Objective\nFix the file.\n\n## Requirements\n- Fix.\n\n## Verification Gate\n- Test.\n"
        text = guard_literals("fix src/app.js", concise)["text"]
        places = [text.find(h) for h in ("## Objective", "## Target Files/Symbols", "## Requirements", "## Verification Gate")]
        self.assertEqual(places, sorted(places))
        self.assertNotIn(-1, places)
        old = guard_literals("fix src/app.js", "## Goal\nFix the file.\n\n## Verification\n- Test.")["text"]
        self.assertLess(old.find("## Goal"), old.find("## Target Files/Symbols"))
        self.assertLess(old.find("## Target Files/Symbols"), old.find("## Verification"))
        self.assertTrue(guard_literals("fix src/app.js", "Fix the file.")["text"].startswith("## Target Files/Symbols\n"))

    def test_a_literal_inside_a_longer_one_is_not_there(self) -> None:
        # Review S4: `src/app.js` counted as kept when the rewrite said `src/app.json`.
        orig = "fix src/app.js, read .env, use --force, set x_y and call getUser()"
        near = "## Objective\nFix it.\n\n## Target Files/Symbols\n- `src/app.json`\n- `.env.local`\n- `--force-with-lease`\n- `max_y`\n- `lib/src/app.js`\n- `getUser().name`\n"
        self.assertEqual(guard_literals(orig, near)["restored"], ["src/app.js", ".env", "--force", "x_y", "getUser()"])
        kept = "## Objective\nFix src/app.js. Read .env, then use --force. Set x_y, call getUser().\n"
        self.assertEqual(guard_literals(orig, kept)["restored"], [])
        quoted = '## Objective\nFix "src/app.js" (`.env`, --force; x_y: getUser()).'
        self.assertEqual(guard_literals(orig, quoted)["restored"], [])
        self.assertEqual(guard_literals("შეასწორე app.js", "## Objective\nშეასწორე შეცდომა app.js-ში.")["restored"], [])

    def test_the_finder_reads_at_most_40_literals_and_20000_characters(self) -> None:
        many = " ".join(f"src/f{i}.py" for i in range(60))
        self.assertEqual(len(extract_literals(many)), _LIT_MAX)
        g = guard_literals(many, "## Objective\nFix them.")
        self.assertEqual((g["found"], len(g["restored"])), (40, 40))      # the documents say "up to 40 in a message"
        self.assertNotIn("src/f40.py", g["text"])
        late = "plain words " * (_LIT_SCAN_MAX // 12 + 1) + " src/late.py"
        self.assertEqual(extract_literals(late), [])
        self.assertEqual(extract_literals("src/early.py " + late), ["src/early.py"])

    def test_no_pattern_slows_down_on_a_long_run_of_its_own_characters(self) -> None:
        # Review S3: `a.` 50,000 times took 13.5 s in the call pattern; `@a` runs were slow in the path and file patterns.
        import time
        for unit in ("a.", "@a", "a/", "+a", "a().", "--a", '"a', "a_", "1,", ".a-"):
            text = unit * (100_000 // len(unit))
            start = time.monotonic()
            for _, pat, _group in _LIT_PATTERNS:
                sum(1 for _ in pat.finditer(text))
            self.assertLess(time.monotonic() - start, 3.0, unit)
        calls = extract_literals("call api.getUser() and a.b.c(), then parse()", with_kind=True)
        self.assertEqual(calls, [("call", "api.getUser()"), ("call", "a.b.c()"), ("call", "parse()")])

    def test_guard_adds_to_an_existing_target_section_and_changes_nothing_when_all_are_there(self) -> None:
        has = "## Objective\nFix it.\n\n## Target Files/Symbols\n- `src/api/users.py`\n\n## Requirements\n- Fix.\n"
        g = guard_literals("fix src/api/users.py and lib/db.py", has)
        self.assertEqual(g["restored"], ["lib/db.py"])
        self.assertEqual(g["text"].count("## Target Files/Symbols"), 1)
        self.assertLess(g["text"].find("lib/db.py"), g["text"].find("## Requirements"))
        full = guard_literals("fix src/api/users.py", has)
        self.assertEqual(full["restored"], [])
        self.assertEqual(full["text"], has)

    def test_guard_never_invents(self) -> None:
        g = guard_literals("make it nicer please", "## Objective\nMake it nicer.")
        self.assertEqual(g, {"text": "## Objective\nMake it nicer.", "found": 0, "restored": []})

    def test_offline_rewrite_never_changes_an_identifier_a_flag_or_a_dotfile(self) -> None:
        text = offline_rewrite("getUser returns null. --force must stay off. .env holds the key name.", mode="balanced")["rewritten_prompt"]
        self.assertIn("- getUser returns null", text)
        self.assertIn("- --force must stay off", text)
        self.assertIn("- .env holds the key name", text)
        self.assertNotIn("GetUser", text)
        self.assertNotIn("Force must", text)

    def test_every_rewrite_reports_literals_and_sentence_counts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env = {"HOME": tmp, "WK_HOME": os.path.join(tmp, "wk-home"), "REPROMPT_DATA_DIR": os.path.join(tmp, "data")}
            with mock.patch.dict(os.environ, env):
                store = RePromptStore(os.path.join(tmp, "data"))
                res = rewrite_with_provider(store, prompt=MESSY, target="claude_code", mode="balanced",
                                            provider_override="offline_template", include_skills=False, save_history=False)
        self.assertEqual(res["literals"]["found"], len(MESSY_LITERALS))
        for lit in MESSY_LITERALS:
            self.assertIn(lit, res["rewritten_prompt"])
        self.assertIn("over_20_words", res["ste"])


class OldAndNewHeadings(unittest.TestCase):
    NEW = "## Objective\nFix it.\n\n## Verification Gate\n- Run the tests."
    OLD = "## Goal\nFix it.\n\n## Verification\n- Run the tests."

    def test_both_contract_forms_are_loop_text(self) -> None:
        self.assertTrue(is_loop_text(self.NEW))
        self.assertTrue(is_loop_text(self.OLD))
        self.assertFalse(is_loop_text("## Objective\nonly a heading"))

    def test_fast_path_reads_both_forms_as_a_contract(self) -> None:
        src = (ROOT / "core" / "fast_path.py").read_text(encoding="utf-8")
        self.assertIn('"## Goal" in text or "## Objective" in text', src)

    def test_skill_sections_land_after_the_objective_or_the_old_goal(self) -> None:
        skills = [{"name": "wk", "domain": "ops", "path": "skills/wk/SKILL.md"}]
        for body in (self.NEW, self.OLD):
            out = ensure_skills_section(body, skills)
            head = "## Objective" if "## Objective" in body else "## Goal"
            self.assertLess(out.find(head), out.find("## Skills to Load"), out)
            self.assertLess(out.find("## Skills to Load"), out.find("## Verification"), out)
            inj = inject_skill_directives(body, {"load_skills": [dict(skills[0], tier=1, repo="local")]})
            self.assertLess(inj.find(head), inj.find("## Skill Directives"), inj)
            self.assertLess(inj.find("## Skill Directives"), inj.find("## Verification"), inj)


class SharedVectors(unittest.TestCase):
    """The same vectors pin panel/src/reprompt-literals.js (panel/test/p2-356-contract.test.js)."""

    VEC = json.loads((ROOT / "test" / "fixtures" / "reprompt-literal-vectors.json").read_text(encoding="utf-8"))

    def test_extract_vectors(self) -> None:
        self.assertGreaterEqual(len(self.VEC["extract"]), 10)
        for v in self.VEC["extract"]:
            self.assertEqual([list(x) for x in extract_literals(v["text"], with_kind=True)], v["literals"], v["text"])

    def test_guard_vectors(self) -> None:
        for v in self.VEC["guard"]:
            g = guard_literals(v["original"], v["rewritten"])
            self.assertEqual((g["text"], g["found"], g["restored"]), (v["text"], v["found"], v["restored"]), v["original"])

    def test_capital_vectors(self) -> None:
        for v in self.VEC["cap"]:
            self.assertEqual(_cap_first(v["in"]), v["out"], v["in"])

    def test_the_vectors_say_what_the_rules_promise(self) -> None:
        by_text = {v["text"]: [lit for _, lit in v["literals"]] for v in self.VEC["extract"]}
        port = next(l for t, l in by_text.items() if "(was 80)" in t)
        self.assertIn("80", port)                                   # a figure in brackets is not a list mark
        listed = next(l for t, l in by_text.items() if t.startswith("1. rename"))
        self.assertNotIn("1", listed)                               # list marks are not figures
        self.assertEqual([l for l in listed if l in ("3", "20", "200")], ["3", "20", "200"])
        self.assertNotIn("iPhone", listed)
        twenty = next(v for v in self.VEC["guard"] if v["original"].startswith("retry 20"))
        self.assertEqual(twenty["restored"], ["20"])                # `20` is not found inside `200ms`
        caps = {v["in"]: v["out"] for v in self.VEC["cap"]}
        self.assertEqual(caps["შეასწორე ფაილი"], "შეასწორე ფაილი")      # Georgian has no sentence capitals
        self.assertEqual(caps["getUser returns null"], "getUser returns null")


class HooksEndToEnd(unittest.TestCase):
    """A messy prompt goes through each hook as a real process and comes out as the contract: every literal intact,
    the user's own message still authoritative. Short approvals, slash commands and raw: pass untouched."""

    # Typed words, 30 to 80 of them, no prefix: the length rule re-prompts it.
    TYPED = ("please change the sign-up page so that the email field is checked before the form is sent, show a short "
             "message under the field when the address is wrong, keep the page fast and do not change the tests in "
             "tests/test_signup.py")

    def _run(self, script: Path, payload: dict, tmp: str) -> dict:
        # Own data folder and own WK_HOME: the owner's real settings and Stop switch never decide this test.
        env = {**os.environ, "REPROMPT_DATA_DIR": tmp, "PLUGIN_DATA": tmp, "TMPDIR": tmp, "WK_HOME": os.path.join(tmp, "wk-home")}
        proc = subprocess.run([sys.executable, str(script)], input=json.dumps(payload), capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout.strip() or "{}")

    def _check(self, text: str, literals) -> None:
        pos = [text.index(h) for h in ORDER]
        self.assertEqual(pos, sorted(pos))
        for lit in literals:
            self.assertIn(lit, text)
        self.assertIn("stays authoritative", text)

    def _store(self, tmp: str) -> None:
        RePromptStore(tmp).save_settings({"provider": "offline_template", "claudeCodeProvider": "offline_template", "hookAutoAll": False})

    def test_claude_code_hook(self) -> None:
        script = ROOT / "reprompt" / "claude-code-plugin" / "bin" / "run-inline-hook.py"
        with tempfile.TemporaryDirectory() as tmp:
            self._store(tmp)
            ctx = self._run(script, {"prompt": "rp: " + MESSY}, tmp)["hookSpecificOutput"]["additionalContext"]
            self._check(ctx, MESSY_LITERALS)
            # Claude Code has no always-on Watchkeeper rule: the contract carries the self-prompt line
            self.assertIn("Write your own plans, helper briefs and handoffs in this form", ctx)
            self.assertTrue(30 < len(self.TYPED.split()) <= 80)
            typed = self._run(script, {"prompt": self.TYPED}, tmp)["hookSpecificOutput"]["additionalContext"]
            self._check(typed, ["tests/test_signup.py"])
            # the paste guard of 9 Dec stands: a quoted error without a prefix is left alone, and so are these
            for untouched in (MESSY, "raw: " + MESSY, "yes, go ahead", "/compact"):
                self.assertNotIn("## Objective", json.dumps(self._run(script, {"prompt": untouched}, tmp)), untouched)

    def test_antigravity_hook(self) -> None:
        script = ROOT / "reprompt" / "scripts" / "reprompt_inline_hook.py"
        with tempfile.TemporaryDirectory() as tmp:
            self._store(tmp)
            out = self._run(script, {"conversationId": "c-356", "lastUserInput": "rp: " + MESSY}, tmp)
            text = out["injectSteps"][0]["systemMessage"]["systemMessage"]
            self._check(text, MESSY_LITERALS)
            # in Antigravity the always-on protocol rule says it once; the hook does not repeat it
            self.assertNotIn("Write your own plans", text)
            typed = self._run(script, {"conversationId": "c-356t", "lastUserInput": self.TYPED}, tmp)
            self._check(typed["injectSteps"][0]["systemMessage"]["systemMessage"], ["tests/test_signup.py"])
            for n, untouched in enumerate((MESSY, "raw: " + MESSY, "yes, go ahead", "/wk status")):
                got = self._run(script, {"conversationId": "c-356-%d" % n, "lastUserInput": untouched}, tmp)
                self.assertNotIn("## Objective", json.dumps(got), untouched)


if __name__ == "__main__":
    unittest.main()
