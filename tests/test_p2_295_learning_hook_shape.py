"""P2-295: the learning hook's PreInvocation answer has the field types Antigravity reads.

Antigravity logged `type mismatch: cannot convert string to message` for this hook
(and the Re-Prompt hooks) from 22 to 29 Nov. Its stack trace runs through
ScrubInternalFields -> scrubMessage -> mapReflect.Range -> Value.Message: the
scrubber treats every map value as a message, so a map with string values
(`metadata: {"user_markdown": "..."}`) panics. These tests pin the shape: objects
where objects are due, strings where strings are due, and no string-valued map.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / "bin" / "wk-learning-hook.py"
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

ALLOWED_STEP_KEYS = {"systemMessage", "userMessage", "errorMessage", "ephemeralMessage"}


def _assert_shape(tc: unittest.TestCase, out: object) -> None:
    tc.assertIsInstance(out, dict, "top level must be a JSON object")
    assert isinstance(out, dict)
    tc.assertTrue(set(out) <= {"injectSteps", "terminationBehavior"}, out.keys())
    if "terminationBehavior" in out:
        tc.assertIsInstance(out["terminationBehavior"], str)
        tc.assertIn(out["terminationBehavior"], ("", "terminate"))
    if "injectSteps" not in out:
        return
    steps = out["injectSteps"]
    tc.assertIsInstance(steps, list)
    tc.assertGreater(len(steps), 0)
    for step in steps:
        tc.assertIsInstance(step, dict)
        tc.assertEqual(len(step), 1, step)
        (kind,) = step.keys()
        tc.assertIn(kind, ALLOWED_STEP_KEYS)
        if kind == "systemMessage":
            sm = step["systemMessage"]
            tc.assertIsInstance(sm, dict, "systemMessage must be a nested object, never a string")
            tc.assertIsInstance(sm.get("systemMessage"), str)
            # No map field: Antigravity's scrubber panics on string-valued maps.
            tc.assertNotIn("metadata", sm)
            tc.assertEqual(set(sm), {"systemMessage"})
        elif kind == "errorMessage":
            tc.assertIsInstance(step[kind], dict)
            tc.assertIsInstance(step[kind].get("userMessage"), str)
        else:
            tc.assertIsInstance(step[kind], str)


class LearningHookShapeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.td = tempfile.TemporaryDirectory()
        self.base = Path(self.td.name)
        self.ws = self.base / "repo"
        self.ws.mkdir()
        self.home = self.base / "home"
        self.home.mkdir()
        self.wk_home = self.base / "wk"
        self.wk_home.mkdir()
        self.db = self.wk_home / "learning" / "snippets.db"
        self.env = {
            k: v for k, v in os.environ.items()
            if k not in ("WK_SNIPPET_SYNC_DIR", "WK_SNIPPET_SYNC_URL", "REPROMPT_INTERNAL_CALL", "WK_SUBAGENT_ACTIVE")
        }
        self.env.update(HOME=str(self.home), WK_HOME=str(self.wk_home), WK_SNIPPET_DB=str(self.db))

    def tearDown(self) -> None:
        self.td.cleanup()

    def _run(self, event: str, payload: dict, hook: Path = HOOK) -> tuple[str, dict]:
        proc = subprocess.run(
            [sys.executable, str(hook), event],
            input=json.dumps(payload), text=True, capture_output=True,
            env=self.env, cwd=str(self.base), timeout=20, check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr[-400:])
        raw = proc.stdout.strip()
        self.assertTrue(raw.startswith("{") and raw.endswith("}"), f"stdout is not one JSON object: {raw[:80]!r}")
        self.assertEqual(len(raw.splitlines()), 1, "stdout must be one line")
        return raw, json.loads(raw)

    def _seed(self) -> None:
        from core.snippet_store import SnippetStore

        prev = {k: os.environ.get(k) for k in ("WK_HOME", "WK_SNIPPET_DB", "HOME")}
        os.environ.update(WK_HOME=str(self.wk_home), WK_SNIPPET_DB=str(self.db), HOME=str(self.home))
        try:
            SnippetStore(self.db).save_snippet(
                title="Interval timer cleanup with unref",
                code="const t = setInterval(fn, 1000);\nif (typeof t.unref === 'function') t.unref();\n",
                language="javascript",
                context="Fix leaked interval timer cleanup in a javascript poller",
                tags=["timer", "unref", "cleanup", "javascript"],
                verification_status="verified_pass",
                verification_cmd="npm test",
                source="test",
                workspace_dir=str(self.ws),
            )
        finally:
            for k, v in prev.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_injection_has_object_fields_and_no_string_map(self) -> None:
        self._seed()
        raw, out = self._run("PreInvocation", {
            "conversationId": "shape_1", "cwd": str(self.ws),
            "lastUserInput": "Fix leaked interval timer cleanup in javascript poller",
        })
        self.assertIn("injectSteps", out, "seeded snippet should produce an injection")
        _assert_shape(self, out)
        self.assertIn("unref", out["injectSteps"][0]["systemMessage"]["systemMessage"])
        self.assertTrue(raw.isascii(), "stdout is ASCII-escaped JSON")

    def test_empty_cases_are_plain_objects(self) -> None:
        for event, payload in (
            ("PreInvocation", {}),
            ("PreInvocation", {"lastUserInput": "ok", "cwd": str(self.ws)}),
            ("PreInvocation", {"lastUserInput": "something real to do", "cwd": str(self.ws)}),  # no DB yet
            ("Stop", {"cwd": str(self.ws)}),
            ("PostToolUse", {"toolCall": {"name": "view_file", "args": {}}}),
            ("UnknownEvent", {}),
        ):
            with self.subTest(event=event, payload=payload):
                _, out = self._run(event, payload)
                self.assertEqual(out, {})

    def test_output_builder_coerces_and_drops_metadata(self) -> None:
        spec = importlib.util.spec_from_file_location("wk_learning_hook_p295", HOOK)
        mod = importlib.util.module_from_spec(spec)
        assert spec.loader is not None
        spec.loader.exec_module(mod)
        self.assertEqual(mod.pre_invocation_output(""), {})
        self.assertEqual(mod.pre_invocation_output(None), {})
        self.assertEqual(mod.pre_invocation_output("   "), {})
        out = mod.pre_invocation_output(12345)
        _assert_shape(self, out)
        self.assertEqual(out["injectSteps"][0]["systemMessage"]["systemMessage"], "12345")
        self.assertEqual(out["terminationBehavior"], "")

    def test_broken_import_still_prints_an_object(self) -> None:
        fake = self.base / "fake"
        (fake / "bin").mkdir(parents=True)
        (fake / "core").mkdir()
        shutil.copy(HOOK, fake / "bin" / "wk-learning-hook.py")
        (fake / "core" / "__init__.py").write_text("", encoding="utf-8")
        (fake / "core" / "learning_engine.py").write_text("raise ImportError('broken on purpose')\n", encoding="utf-8")
        _, out = self._run("PreInvocation", {"lastUserInput": "real work"}, hook=fake / "bin" / "wk-learning-hook.py")
        self.assertEqual(out, {})


if __name__ == "__main__":
    unittest.main()
