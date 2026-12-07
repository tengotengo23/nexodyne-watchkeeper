"""P2-295: at the start of a Claude tab the hook bus adds wk-bridge's lines (what Gemini finished, how the work was handed
out against the aim, the project's notes desk), and at SubagentStart it counts the helper for that share.
Antigravity gets neither. Everything runs in a temporary WK_HOME; nothing starts claude, agy or Antigravity.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from core import hook_bus  # noqa: E402
from test_p2_272_lifecycle import _TempHome  # noqa: E402


def _proc(stdout: str = "", code: int = 0) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args=[], returncode=code, stdout=stdout, stderr="")


def _iso(offset_s: float = 0.0) -> str:
    return dt.datetime.fromtimestamp(time.time() + offset_s, dt.timezone.utc).isoformat().replace("+00:00", "Z")


class _Base(_TempHome):
    def setUp(self) -> None:
        super().setUp()
        self._prev_graph = os.environ.get("WK_GRAPHIFY_DEFAULT")
        os.environ["WK_GRAPHIFY_DEFAULT"] = "0"
        # P2-306: these tests cover the plugin printing the start lines itself; the real ~/.claude settings (HOME is not
        # moved here) may run claude-notes' start hook, which makes the plugin step aside (tests/test_p2_306_start_brief.py).
        brief = mock.patch.dict(os.environ, {"WK_START_BRIEF": "1"})
        brief.start()
        self.addCleanup(brief.stop)

    def tearDown(self) -> None:
        if self._prev_graph is None:
            os.environ.pop("WK_GRAPHIFY_DEFAULT", None)
        else:
            os.environ["WK_GRAPHIFY_DEFAULT"] = self._prev_graph
        super().tearDown()

    def _claude(self, event: str, **more) -> dict:
        return {"session_id": "s1", "hook_event_name": event, "cwd": str(self.repo), **more}

    def _antigravity(self) -> dict:
        return {"conversationId": "c1", "cwd": str(self.repo)}

    def _run(self, event: str, payload: dict, lines_out: str = "", lines_code: int = 0, bypass: bool = False):
        calls: list[tuple[str, list[str], str]] = []

        def fake(script, args, raw, timeout_s=20.0, extra_env=None):  # P2-306 A: the runner takes extra_env
            calls.append((script, list(args), raw))
            if script == "wk-bridge.mjs" and list(args)[:1] == ["lines"]:
                return _proc(lines_out, lines_code)
            return _proc("")

        with mock.patch.object(hook_bus, "_run_node_script", side_effect=fake):
            code, out, _ = hook_bus.handle_event(event, json.dumps(payload), bypass_subprocesses=bypass)
        return code, out, calls


class StartLinesWiringTests(_Base):
    LINES = (
        "Gemini desk: 1 merged to look at. See: wk-bridge desk\n"
        "Work handed out in the last 7 days: 3 to Gemini (1 merged), 4 to Claude's own helpers. Gemini's share: 43% (aim: 50 to 70%).\n"
        "Notes desk: 2 doable (1 with Gemini).\n"
    )

    def test_claude_session_start_adds_the_lines_for_its_own_folder(self) -> None:
        code, out, calls = self._run("SessionStart", self._claude("SessionStart", source="startup"), lines_out=self.LINES)
        self.assertEqual(code, 0)
        asked = [c for c in calls if c[0] == "wk-bridge.mjs"]
        self.assertEqual(asked, [("wk-bridge.mjs", ["lines", "--project", str(self.repo)], "")])
        ctx = json.loads(out)["hookSpecificOutput"]["additionalContext"]
        self.assertIn(self.LINES.strip(), ctx)
        self.assertEqual(json.loads(out)["hookSpecificOutput"]["hookEventName"], "SessionStart")

    def test_at_most_three_lines_each_cut_at_240_characters(self) -> None:
        long = "\n".join(["A" * 400, "", "second", "third", "fourth", "fifth"]) + "\n"
        _, out, _ = self._run("SessionStart", self._claude("SessionStart", source="startup"), lines_out=long)
        ctx = json.loads(out)["hookSpecificOutput"]["additionalContext"]
        self.assertIn("A" * 240 + "\nsecond\nthird", ctx)
        self.assertNotIn("A" * 241, ctx)
        self.assertNotIn("fourth", ctx)

    def test_nothing_to_say_or_a_failed_run_adds_nothing(self) -> None:
        for lines_out, lines_code in (("", 0), ("  \n\n", 0), ("half a line", 2)):
            _, out, calls = self._run("SessionStart", self._claude("SessionStart", source="startup"), lines_out=lines_out, lines_code=lines_code)
            self.assertEqual(len([c for c in calls if c[1][:1] == ["lines"]]), 1)
            self.assertNotIn("half a line", out)
            self.assertNotIn("additionalContext", out)

    def test_antigravity_and_bypassed_runs_never_ask_for_the_lines(self) -> None:
        _, out, calls = self._run("SessionStart", self._antigravity(), lines_out=self.LINES)
        self.assertEqual([c for c in calls if c[0] == "wk-bridge.mjs"], [])
        self.assertNotIn("Gemini desk", out)
        _, out, calls = self._run("SessionStart", self._claude("SessionStart", source="startup"), lines_out=self.LINES, bypass=True)
        self.assertEqual(calls, [])
        self.assertNotIn("Gemini desk", out)


class HelperCountWiringTests(_Base):
    def test_claude_subagent_start_passes_the_hook_input_on(self) -> None:
        payload = self._claude("SubagentStart", agent_id="agent-7", agent_type="builder")
        code, out, calls = self._run("SubagentStart", payload)
        self.assertEqual((code, out), (0, "{}\n"))
        self.assertEqual(calls, [("wk-bridge.mjs", ["helper-start"], json.dumps(payload))])

    def test_antigravity_and_bypassed_runs_are_not_counted(self) -> None:
        self.assertEqual(self._run("SubagentStart", self._antigravity())[2], [])
        self.assertEqual(self._run("SubagentStart", self._claude("SubagentStart", agent_type="builder"), bypass=True)[2], [])
        self.assertEqual(self._run("SubagentStop", self._claude("SubagentStop", agent_type="builder"))[2], [])

    def test_a_failed_count_never_holds_the_helper_up(self) -> None:
        with mock.patch.object(hook_bus, "_run_node_script", return_value=_proc("", 2)):
            code, out, _ = hook_bus.handle_event("SubagentStart", json.dumps(self._claude("SubagentStart", agent_type="builder")))
        self.assertEqual((code, out), (0, "{}\n"))


class RealRunTests(_Base):
    """The same two paths with the real wk-bridge program (node), still inside the temporary WK_HOME."""

    def test_helper_start_writes_one_private_line_and_the_lines_read_it(self) -> None:
        log = self.wk_home / "bridge" / "claude-helpers.jsonl"
        self.assertEqual(hook_bus._start_lines(self.repo), "")
        self.assertFalse(log.exists(), "reading must not create the count")
        payload = self._claude("SubagentStart", agent_id="agent-7", agent_type="builder", prompt="words that must not be kept")
        for _ in range(2):  # the same helper reported twice is one line
            code, out, _ = hook_bus.handle_event("SubagentStart", json.dumps(payload))
            self.assertEqual((code, out), (0, "{}\n"))
        rows = [json.loads(ln) for ln in log.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]["type"], rows[0]["id"], sorted(rows[0])), ("builder", "agent-7", ["at", "id", "type"]))
        self.assertEqual(log.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("words that must not be kept", log.read_text(encoding="utf-8"))
        # one helper is below the five packages a share needs: still nothing to say
        self.assertEqual(hook_bus._start_lines(self.repo), "")
        with log.open("a", encoding="utf-8") as fh:
            for i in range(4):
                fh.write(json.dumps({"at": _iso(-60 * (i + 1)), "type": "builder"}) + "\n")
        text = hook_bus._start_lines(self.repo)
        self.assertTrue(text.startswith("Work handed out since the count began less than an hour ago: 0 to Gemini (0 merged), 5 to Claude's own helpers. Gemini's share: 0% (aim: 50 to 70%)."), text)
        self.assertTrue(text.endswith("Below the aim: queue self-contained packages for Gemini (/wk-add-task)."), text)
        self.assertEqual(len(text.splitlines()), 1)
        # with the Stop switch on, the share is still shown but nothing is asked for
        (self.wk_home / "KILL").write_text("", encoding="utf-8")
        self.assertTrue(hook_bus._start_lines(self.repo).endswith("(aim: 50 to 70%)."))


if __name__ == "__main__":
    import unittest

    unittest.main()
