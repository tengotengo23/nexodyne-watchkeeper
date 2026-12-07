"""P2-305 R1: core/hook_bus.py catches every error (the extras never block; only the old PreToolUse run that still runs the
guard fails closed), its --extras run leaves the guard and the evidence gate to bin/wk-hook.mjs, the learning counts of the
status and doctor read real numbers again (the old query named a sync_outbox column that does not exist, so every count read 0),
and the doctor's two lines on the safety check. Temporary HOME and WK_HOME only."""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import hook_bus, wk_cli  # noqa: E402
from core.snippet_store import SnippetStore  # noqa: E402

STAMP = r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"
LONG = "sk-ant-" + "Q" * 40  # a made-up token: never written out whole


class _TempHome(unittest.TestCase):
    def setUp(self) -> None:
        self.base = Path(tempfile.mkdtemp(prefix="wk-r1-py-")).resolve()
        self.home = self.base / "home"
        self.wk = self.home / ".wk"
        self.proj = self.base / "proj"
        for d in (self.wk, self.proj):
            d.mkdir(parents=True)
        env = mock.patch.dict(os.environ, {"HOME": str(self.home), "WK_HOME": str(self.wk)})
        env.start()
        self.addCleanup(env.stop)
        for key in ("WK_SNIPPET_DB", "WK_SNIPPET_SYNC_DIR", "WK_CLAUDE_JOB", "WK_ENGINE", "CLAUDE_PROJECT_DIR"):
            os.environ.pop(key, None)  # put back by env.stop
        self.addCleanup(shutil.rmtree, self.base, True)

    def errors(self) -> list[str]:
        f = self.wk / "logs" / "hook-errors.log"
        return f.read_text(encoding="utf-8").splitlines() if f.exists() else []

    def main(self, argv: list[str], stdin: str = "{}") -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO(stdin)), redirect_stdout(out), redirect_stderr(err):
            code = hook_bus.main(argv)
        return code, out.getvalue(), err.getvalue()


class HookBusMainCatchAll(_TempHome):
    def test_a_module_that_failed_to_load_is_logged_and_never_blocks_an_extra(self) -> None:
        with mock.patch.object(hook_bus, "_IMPORT_ERROR", ImportError("simulated")):
            for argv in (["PreToolUse", "--extras"], ["Stop", "--extras"], ["SessionStart"], ["PostToolUse"]):
                self.assertEqual(self.main(argv), (0, "", ""), argv)
            # the old run without --extras runs the guard itself, so there it still fails closed
            self.assertEqual(self.main(["PreToolUse"]), (2, "", "watchkeeper hook bus error, failing closed: ImportError: simulated\n"))
        lines = self.errors()
        self.assertEqual(len(lines), 5, lines)
        self.assertRegex(lines[0], rf"^{STAMP} hook_bus PreToolUse extras: ImportError: simulated$")
        self.assertRegex(lines[1], rf"^{STAMP} hook_bus Stop extras: ImportError: simulated$")
        self.assertRegex(lines[2], rf"^{STAMP} hook_bus SessionStart: ImportError: simulated$")
        self.assertRegex(lines[4], rf"^{STAMP} hook_bus PreToolUse: ImportError: simulated$")
        self.assertEqual((self.wk / "logs" / "hook-errors.log").stat().st_mode & 0o777, 0o600)

    def test_every_error_inside_the_run_is_caught_and_no_long_token_is_written_out(self) -> None:
        for exc in (RuntimeError(f"boom {LONG}"), KeyError("x"), SystemExit(3)):
            with mock.patch.object(hook_bus, "handle_event", side_effect=exc):
                self.assertEqual(self.main(["Stop", "--extras"]), (0, "", ""), repr(exc))
                self.assertEqual(self.main(["UserPromptSubmit"]), (0, "", ""), repr(exc))
        with mock.patch.object(hook_bus, "handle_event", side_effect=RuntimeError(f"boom {LONG}")):
            code, out, err = self.main(["PreToolUse"])
        self.assertEqual((code, out), (2, ""))
        self.assertEqual(err, "watchkeeper hook bus error, failing closed: RuntimeError: boom [long token hidden]\n")
        lines = self.errors()
        self.assertEqual(len(lines), 7, lines)
        self.assertTrue(lines[0].endswith(" hook_bus Stop extras: RuntimeError: boom [long token hidden]"), lines[0])
        self.assertTrue(lines[4].endswith(" hook_bus Stop extras: SystemExit: 3"), lines[4])
        self.assertNotIn("QQQQ", "\n".join(lines))

    def test_the_extras_flag_reaches_handle_event_and_an_extra_that_fails_is_logged_not_shown(self) -> None:
        with mock.patch.object(hook_bus, "handle_event", return_value=(1, "", "handoff broke\n")) as he:
            self.assertEqual(self.main(["Stop", "--extras"], '{"a": 1}'), (0, "", ""))
        he.assert_called_once_with("Stop", '{"a": 1}', extras_only=True)
        self.assertRegex(self.errors()[-1], rf"^{STAMP} hook_bus Stop extras: RuntimeError: exit 1: handoff broke$")
        # without --extras the code and the output pass through, as before
        with mock.patch.object(hook_bus, "handle_event", return_value=(2, "o", "e")) as he:
            self.assertEqual(self.main(["PreToolUse"]), (2, "o", "e"))
        he.assert_called_once_with("PreToolUse", "{}", extras_only=False)
        self.assertEqual(len(self.errors()), 1)
        # bin/wk-hook.mjs adds --stop-switch when it found the Stop switch on; it reaches handle_event, never the event name
        with mock.patch.object(hook_bus, "handle_event", return_value=(0, "", "")) as he:
            self.assertEqual(self.main(["Stop", "--extras", "--stop-switch"], "{}"), (0, "", ""))
        he.assert_called_once_with("Stop", "{}", extras_only=True, stop_switch_on=True)

    def test_no_event_name(self) -> None:
        self.assertEqual(self.main([]), (2, "", "usage: hook_bus.py <EventName> [--extras]\n"))
        self.assertEqual(self.errors(), [])
        self.assertEqual(self.main(["--extras"]), (0, "", ""))
        self.assertRegex(self.errors()[0], rf"^{STAMP} hook_bus extras: ValueError: no event name given$")

    def test_a_real_import_failure_in_a_fresh_process(self) -> None:
        runner = textwrap.dedent(
            """
            import builtins, runpy, sys
            real = builtins.__import__
            def fake(name, *args, **kwargs):
                if name == "core.graph_bridge":
                    raise ImportError("simulated")
                return real(name, *args, **kwargs)
            builtins.__import__ = fake
            script = sys.argv[1]
            sys.argv = [script] + sys.argv[2:]
            runpy.run_path(script, run_name="__main__")
            """
        )
        def run(*argv: str) -> subprocess.CompletedProcess[str]:
            return subprocess.run([sys.executable, "-c", runner, str(ROOT / "core" / "hook_bus.py"), *argv], input="{}",
                                  capture_output=True, text=True, env=dict(os.environ), cwd=str(self.proj), timeout=60)
        for argv in (("Stop", "--extras"), ("PreToolUse", "--extras")):
            r = run(*argv)
            self.assertEqual((r.returncode, r.stdout, r.stderr), (0, "", ""), argv)
        r = run("PreToolUse")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertEqual(r.stderr, "watchkeeper hook bus error, failing closed: ImportError: simulated\n")
        lines = self.errors()
        self.assertEqual(len(lines), 3, lines)
        self.assertTrue(all(line.endswith(": ImportError: simulated") for line in lines), lines)


class HookBusExtrasRun(_TempHome):
    def run_event(self, event: str, payload: dict, extras: bool, node=None, bridge: str = "", switch: bool = False):
        calls: list[tuple[str, list[str]]] = []

        def fake_node(name: str, args: list[str], raw: str, timeout_s: float = 20.0) -> subprocess.CompletedProcess[str]:
            calls.append((name, list(args)))
            if node:
                return node(name)
            return subprocess.CompletedProcess(args=[name], returncode=0, stdout="", stderr="")

        with mock.patch.object(hook_bus, "_run_node_script", side_effect=fake_node), \
                mock.patch.object(hook_bus, "_bridge_stop_reason", return_value=bridge), \
                mock.patch.object(hook_bus, "scan_workspace_for_corrections", return_value=None), \
                mock.patch.object(hook_bus, "scan_hanging_tasks", return_value={"hungCount": 0}), \
                mock.patch.object(hook_bus, "check_blast_radius", return_value={"high_impact": False}):
            res = hook_bus.handle_event(event, json.dumps(payload), extras_only=extras, stop_switch_on=switch)
        return res, calls

    def edit(self) -> dict:
        return {"session_id": "r1", "cwd": str(self.proj), "hook_event_name": "PreToolUse", "tool_name": "Edit",
                "tool_input": {"file_path": str(self.proj / "a.py"), "old_string": "a", "new_string": "b"}}

    def stop(self) -> dict:
        return {"session_id": "r1", "cwd": str(self.proj), "hook_event_name": "Stop", "stop_hook_active": False}

    def test_pre_tool_use_extras_do_not_run_the_guard(self) -> None:
        self.assertEqual(self.run_event("PreToolUse", self.edit(), True), ((0, "", ""), []))
        self.assertEqual(self.run_event("PreToolUse", self.edit(), False), ((0, "", ""), [("wk-guard.mjs", [])]))

    def test_stop_extras_run_the_handoff_but_not_the_evidence_gate(self) -> None:
        self.assertEqual(self.run_event("Stop", self.stop(), True), ((0, "", ""), [("wk-handoff.mjs", ["stop"])]))
        self.assertEqual(self.run_event("Stop", self.stop(), False), ((0, "", ""), [("wk-evidence.mjs", ["gate"]), ("wk-handoff.mjs", ["stop"])]))
        # without --extras an evidence block still ends the run there, as before
        block = '{"decision":"block","reason":"Evidence gate: x"}\n'
        res, calls = self.run_event("Stop", self.stop(), False, node=lambda n: subprocess.CompletedProcess(args=[n], returncode=0, stdout=block if n == "wk-evidence.mjs" else "", stderr=""))
        self.assertEqual((res, calls), ((0, block, ""), [("wk-evidence.mjs", ["gate"])]))

    def test_the_extras_still_block_on_purpose_where_they_did(self) -> None:
        # the bridge hands the next waiting task to this tab with a block; that is an extra's own decision, kept
        (code, out, err), _calls = self.run_event("Stop", self.stop(), True, bridge="next handoff")
        self.assertEqual((code, json.loads(out), err), (0, {"decision": "block", "reason": "next handoff"}, ""))
        held = '{"decision":"block","reason":"handoff waits"}\n'
        res, _calls = self.run_event("Stop", self.stop(), True, node=lambda n: subprocess.CompletedProcess(args=[n], returncode=0, stdout=held, stderr=""))
        self.assertEqual(res, (0, held, ""))

    def test_with_the_stop_switch_flag_the_extras_check_no_continue_file_and_claim_no_handoff(self) -> None:
        # P2-305 R1, review must-fix 1: bin/wk-hook.mjs passes --stop-switch when it finds ~/.wk/KILL or $WK_HOME/KILL; the extras
        # then do what they do while $WK_HOME/KILL exists: no continue-file check (wk-handoff), no bridge claim
        held = self.run_event("Stop", self.stop(), True, bridge="next handoff")
        self.assertEqual(held, ((0, json.dumps({"decision": "block", "reason": "next handoff"}) + "\n", ""), [("wk-handoff.mjs", ["stop"])]))
        self.assertEqual(self.run_event("Stop", self.stop(), True, bridge="next handoff", switch=True), ((0, "", ""), []))
        (self.wk / "KILL").write_text("", encoding="utf-8")
        self.assertEqual(self.run_event("Stop", self.stop(), True, bridge="next handoff"), ((0, "", ""), []))
        self.assertEqual(self.errors(), [])

    def test_the_clipboard_copy_still_runs_under_the_stop_switch_as_it_did(self) -> None:
        os.environ.pop("WK_RUNTIME_DIR", None)  # the session state then lives in the temporary WK_HOME; put back by env.stop
        hook_bus.StateStore(workspace_dir=self.proj).update_session(
            "r1", lambda st: st.__setitem__("standalone_reprompt", {"active": True, "clean_text": "Rewritten prompt"}))
        copied = {"ok": True, "backend": "test", "chars": 16}
        with mock.patch.object(hook_bus, "copy_to_clipboard", return_value=copied) as cp:
            res, calls = self.run_event("Stop", self.stop(), True, bridge="next handoff", switch=True)
        cp.assert_called_once()
        self.assertEqual(cp.call_args.args, ("Rewritten prompt",))
        self.assertEqual((res, calls), ((0, json.dumps({"systemMessage": "Watchkeeper copied rewritten prompt to clipboard (test, 16 chars)."}) + "\n", ""), []))
        self.assertIsNone(hook_bus.StateStore(workspace_dir=self.proj).get_session("r1").get("standalone_reprompt"))

    def test_a_handoff_that_fails_is_logged_in_the_extras_run_and_passed_on_without_it(self) -> None:
        broken = lambda n: subprocess.CompletedProcess(args=[n], returncode=1, stdout="", stderr="handoff broke\n")  # noqa: E731
        self.assertEqual(self.run_event("Stop", self.stop(), True, node=broken)[0], (0, "", ""))
        self.assertRegex(self.errors()[-1], rf"^{STAMP} hook_bus Stop extras: RuntimeError: wk-handoff.mjs stop exited 1: handoff broke$")
        self.assertEqual(self.run_event("Stop", self.stop(), False, node=broken)[0], (1, "", "handoff broke\n"))
        self.assertEqual(len(self.errors()), 1)


class LearningCountsReadOnly(_TempHome):
    """The DB branch of wk_cli._read_learning_stats_readonly (no summary.json): the counts SnippetStore's own summary gives."""

    def setUp(self) -> None:
        super().setUp()
        self.db = self.wk / "learning" / "snippets.db"
        os.environ["WK_SNIPPET_DB"] = str(self.db)

    def fill(self) -> SnippetStore:
        store = SnippetStore(self.db)
        now = "2026-12-07T00:00:00Z"
        conn = sqlite3.connect(str(self.db))
        try:
            for i, status in enumerate(("verified_pass", "verified_pass", "unverified")):
                conn.execute("INSERT INTO snippets (id, fingerprint, title, language, code, verification_status, author_id, created_at, updated_at) "
                             "VALUES (?, ?, 't', 'python', 'x = 1', ?, 'me', ?, ?)", (f"s{i}", f"fp{i}", status, now, now))
            for i in range(2):
                conn.execute("INSERT INTO corrections (id, author_id, created_at) VALUES (?, 'me', ?)", (f"c{i}", now))
            for i, active in enumerate((1, 0)):
                conn.execute("INSERT INTO heuristics (id, rule_text, active, created_at, updated_at) VALUES (?, 'rule', ?, ?, ?)", (f"h{i}", active, now, now))
            for i, status in enumerate(("pending", "pending", "synced")):
                conn.execute("INSERT INTO sync_outbox (id, entity_type, entity_id, payload_json, status, created_at) VALUES (?, 'snippet', ?, '{}', ?, ?)",
                             (f"o{i}", f"s{i}", status, now))
            conn.commit()
        finally:
            conn.close()
        summary = self.db.parent / "summary.json"
        if summary.exists():
            summary.unlink()
        return store

    def test_the_counts_are_read_from_the_database_and_match_the_store(self) -> None:
        store = self.fill()
        got = wk_cli._read_learning_stats_readonly(self.db)
        self.assertEqual(got, {"available": True, "snippetCount": 3, "verifiedCount": 2, "correctionCount": 2, "heuristicCount": 1, "pendingSyncCount": 2})
        self.assertFalse((self.db.parent / "summary.json").exists(), "the reader writes nothing")
        stats = store.stats()  # the store's own numbers (it writes summary.json)
        for key in ("snippetCount", "verifiedCount", "correctionCount", "heuristicCount", "pendingSyncCount"):
            self.assertEqual(got[key], stats[key], key)
        self.assertEqual(wk_cli._read_learning_stats_readonly(self.db), got, "summary.json gives the same numbers")

    def test_a_count_that_cannot_be_read_zeroes_no_other(self) -> None:
        self.db.parent.mkdir(parents=True)
        conn = sqlite3.connect(str(self.db))
        try:  # an older outbox with a synced column, as the old query expected: its count reads 0, the others stay real
            conn.executescript(
                "CREATE TABLE snippets (id TEXT, verification_status TEXT);"
                "CREATE TABLE sync_outbox (id TEXT, synced INTEGER);"
                "INSERT INTO snippets VALUES ('a', 'verified_pass'), ('b', 'unverified');"
                "INSERT INTO sync_outbox VALUES ('o', 0);"
            )
            conn.commit()
        finally:
            conn.close()
        before = hashlib.sha256(self.db.read_bytes()).hexdigest()
        got = wk_cli._read_learning_stats_readonly(self.db)
        self.assertEqual(got, {"available": True, "snippetCount": 2, "verifiedCount": 1, "correctionCount": 0, "heuristicCount": 0, "pendingSyncCount": 0})
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), before, "read only")

    def test_a_file_that_is_no_database_reads_zero(self) -> None:
        self.db.parent.mkdir(parents=True)
        self.db.write_bytes(b"not a database at all, just text" * 64)
        self.assertEqual(wk_cli._read_learning_stats_readonly(self.db),
                         {"available": True, "snippetCount": 0, "verifiedCount": 0, "correctionCount": 0, "heuristicCount": 0, "pendingSyncCount": 0})


class DoctorSafetyLines(_TempHome):
    def make_root(self, name: str = "watchkeeper", launcher: str | None = None, reverse: bool = False, hook: bool = True) -> Path:
        root = Path(tempfile.mkdtemp(prefix="plugin-", dir=self.base))
        (root / ".claude-plugin").mkdir()
        (root / ".claude-plugin" / "plugin.json").write_text(json.dumps({"name": name}), encoding="utf-8")
        (root / "bin").mkdir()
        if hook:
            (root / "bin" / "wk-hook.mjs").write_text("// stand-in\n", encoding="utf-8")
        hooks = json.loads((ROOT / "hooks" / "hooks.json").read_text(encoding="utf-8"))
        if reverse:
            hooks["hooks"]["PreToolUse"].reverse()
        (root / "hooks").mkdir()
        (root / "hooks" / "hooks.json").write_text(json.dumps(hooks), encoding="utf-8")
        if launcher is not None:
            (root / "bin" / "claude-run.mjs").write_text(launcher, encoding="utf-8")
        return root

    def settings(self, data) -> None:
        f = self.home / ".claude" / "settings.json"
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")

    def tabs(self, root: Path | None = None) -> dict:
        return wk_cli.safety_check_lines(home=self.home, root=root or self.make_root())[0]

    def test_tabs_line(self) -> None:
        off = "safety check OFF in your Claude tabs "
        self.assertEqual(self.tabs(), {"name": "safety_check_tabs", "ok": True, "status": "off", "mark": "OFF",
                                       "detail": off + "(there is no ~/.claude/settings.json, so no plugin is enabled)"})
        self.settings({"enabledPlugins": {"watchkeeper@nexodyne": True}})
        self.assertEqual(self.tabs(), {"name": "safety_check_tabs", "ok": True, "status": "on", "mark": "ON",
                                       "detail": "safety check ON in your Claude tabs (watchkeeper@nexodyne is enabled in ~/.claude/settings.json)"})
        not_enabled = off + "(the watchkeeper plugin is not enabled in ~/.claude/settings.json)"
        for data in ({"enabledPlugins": {"watchkeeper@nexodyne": False, "watchkeeper-usage@m": True, "my-watchkeeper@m": True}},
                     {"enabledPlugins": {"watchkeeper@nexodyne": "true"}},
                     {"enabledPlugins": ["watchkeeper@nexodyne"]},
                     {"plugins": {"watchkeeper@nexodyne": True}},
                     []):
            self.settings(data)
            self.assertEqual(self.tabs()["detail"], not_enabled, data)
        self.settings("{ not json")
        self.assertEqual(self.tabs()["detail"], off + "(~/.claude/settings.json could not be read (JSONDecodeError))")
        # the plugin's own name comes from .claude-plugin/plugin.json
        self.settings({"enabledPlugins": {"wk-dev@local": True}})
        self.assertEqual(self.tabs(self.make_root(name="wk-dev"))["status"], "on")

    def test_only_enabled_plugins_is_read_from_settings(self) -> None:
        self.settings({"env": {"SOME_TOKEN": LONG}, "apiKeyHelper": f"echo {LONG}", "enabledPlugins": {"watchkeeper@nexodyne": True}})
        lines = wk_cli.safety_check_lines(home=self.home, root=self.make_root())
        self.assertNotIn("QQQQ", json.dumps(lines))
        self.assertNotIn("SOME_TOKEN", json.dumps(lines))
        self.assertEqual(lines[0]["status"], "on")

    def test_jobs_line(self) -> None:
        def jobs(**kw) -> dict:
            return wk_cli.safety_check_lines(home=self.home, root=self.make_root(**kw))[1]
        off = "safety check OFF for jobs "
        self.assertEqual(jobs(hook=False)["detail"], off + "(bin/wk-hook.mjs is missing)")
        self.assertEqual(jobs(reverse=True)["detail"], off + "(hooks/hooks.json does not run bin/wk-hook.mjs first on PreToolUse and Stop)")
        self.assertEqual(jobs()["detail"], off + "(the job launcher bin/claude-run.mjs does not exist yet)")
        self.assertEqual(jobs(launcher="spawn('claude', ['-p'])\n")["detail"], off + "(the job launcher bin/claude-run.mjs does not pass --plugin-dir)")
        self.assertEqual(jobs(launcher="spawn('claude', ['--plugin-dir', ROOT, '-p'])\n"),
                         {"name": "safety_check_jobs", "ok": True, "status": "on", "mark": "ON", "detail": "safety check ON for jobs (--plugin-dir)"})
        self.assertEqual(jobs(hook=False)["status"], "off")

    def test_the_real_plugin_runs_wk_hook_first(self) -> None:
        line = wk_cli.safety_check_lines(home=self.home)[1]
        launcher = ROOT / "bin" / "claude-run.mjs"
        if launcher.is_file() and "--plugin-dir" in launcher.read_text(encoding="utf-8"):
            self.assertEqual(line["status"], "on")
        else:  # until the job launcher passes --plugin-dir, the line says so; never that the hooks are out of order
            self.assertRegex(line["detail"], r"^safety check OFF for jobs \(the job launcher bin/claude-run\.mjs does not")

    def test_the_plain_view_marks_on_and_off(self) -> None:
        self.settings({"enabledPlugins": {"watchkeeper@nexodyne": True}})
        lines = wk_cli.safety_check_lines(home=self.home, root=self.make_root())
        text = wk_cli._format_human({"ok": True, "checks": lines + [{"name": "graph", "ok": True, "detail": "fine"}, {"name": "kill", "ok": False, "detail": "on"}]})
        self.assertEqual(text.splitlines(), [
            "Watchkeeper Doctor: PASS",
            "  [ON] safety_check_tabs: safety check ON in your Claude tabs (watchkeeper@nexodyne is enabled in ~/.claude/settings.json)",
            "  [OFF] safety_check_jobs: safety check OFF for jobs (the job launcher bin/claude-run.mjs does not exist yet)",
            "  [OK] graph: fine",
            "  [FAIL] kill: on",
        ])


if __name__ == "__main__":
    unittest.main()
