"""P2-298: the short how-to after install. The first Claude Code session shows config/howto.json once per edition, as a
message for the owner (systemMessage, not context for Claude); a new edition shows it again; Antigravity and the Stop
switch stay silent. A temporary WK_HOME only; nothing starts claude, agy or Antigravity.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from core import hook_bus  # noqa: E402
from test_p2_295_start_lines import _Base  # noqa: E402

TITLE = "How to use Watchkeeper"


class HowtoOnceTests(_Base):
    def _file(self, body) -> Path:
        f = self.base / "howto.json"
        f.write_text(body if isinstance(body, str) else json.dumps(body), encoding="utf-8")
        return f

    def test_the_real_file_once_per_edition(self) -> None:
        j = json.loads(hook_bus.HOWTO_FILE.read_text(encoding="utf-8"))
        lines = hook_bus._howto_once().split("\n")
        self.assertEqual(lines[0], TITLE)
        self.assertEqual(lines[1:], [f"{i}. {s}" for i, s in enumerate(j["steps"], 1)])
        self.assertEqual((self.wk_home / "howto-shown").read_text(encoding="utf-8"), f"{j['edition']}\n")
        self.assertEqual(hook_bus._howto_once(), "", "shown once")

    def test_a_new_edition_shows_again_and_an_odd_file_shows_nothing(self) -> None:
        f = self._file({"edition": 1, "title": "T", "steps": ["a\u0007b", "  ", 5, "c"]})
        with mock.patch.object(hook_bus, "HOWTO_FILE", f):
            self.assertEqual(hook_bus._howto_once(), "T\n1. a b\n2. c")
            self.assertEqual(hook_bus._howto_once(), "")
            self._file({"edition": 2, "steps": ["x" * 400, *["d"] * 10]})
            lines = hook_bus._howto_once().split("\n")
            self.assertEqual([lines[0], len(lines), len(lines[1])], [TITLE, 9, 3 + 300])
            bad_files = ({"edition": True, "steps": ["x"]}, {"edition": 0, "steps": ["x"]}, {"edition": "3", "steps": ["x"]},
                         {"edition": 3.0, "steps": ["x"]}, {"edition": 3, "steps": []}, {"edition": 3}, [1], "not json")
            for bad in bad_files:
                self._file(bad)
                self.assertEqual(hook_bus._howto_once(), "", repr(bad))
            self.assertEqual((self.wk_home / "howto-shown").read_text(encoding="utf-8"), "2\n", "an odd file leaves the record alone")
            f.unlink()
            self.assertEqual(hook_bus._howto_once(), "")

    def test_the_first_claude_session_shows_it_to_the_owner_once(self) -> None:
        code, out, _ = self._run("SessionStart", self._claude("SessionStart", source="startup"))
        self.assertEqual(code, 0)
        o = json.loads(out)
        self.assertTrue(o["systemMessage"].startswith(TITLE + "\n1. "), o)
        self.assertNotIn(TITLE, json.dumps(o.get("hookSpecificOutput", {})), "a message for the owner, not context for Claude")
        _, out, _ = self._run("SessionStart", self._claude("SessionStart", source="startup"))
        self.assertNotIn(TITLE, out)

    def test_antigravity_and_the_stop_switch_stay_silent(self) -> None:
        _, out, _ = self._run("SessionStart", self._antigravity())
        self.assertNotIn(TITLE, out)
        self.assertFalse((self.wk_home / "howto-shown").exists())
        (self.wk_home / "KILL").write_text("stopped\n", encoding="utf-8")
        _, out, _ = self._run("SessionStart", self._claude("SessionStart", source="startup"))
        self.assertNotIn(TITLE, out)
        self.assertFalse((self.wk_home / "howto-shown").exists(), "nothing recorded while stopped")
        (self.wk_home / "KILL").unlink()
        _, out, _ = self._run("SessionStart", self._claude("SessionStart", source="startup"))
        self.assertIn(TITLE, out)
