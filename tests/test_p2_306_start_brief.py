"""P2-306: the plugin's start brief steps aside when claude-notes' start hook already prints it (no tokens paid twice)."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from core import hook_bus  # noqa: E402

CMD = 'f="$HOME/Developer/claude-notes/bin/start-hook.sh"; [ -f "$f" ] && bash "$f"; exit 0'


def _settings(home: Path, command: str | None) -> None:
    (home / ".claude").mkdir(parents=True, exist_ok=True)
    hooks = {"SessionStart": [{"matcher": "startup", "hooks": [{"type": "command", "command": command}]}]} if command else {}
    (home / ".claude" / "settings.json").write_text(json.dumps({"hooks": hooks}), encoding="utf-8")


class StartBriefElsewhereTests(unittest.TestCase):
    def _check(self, command: str | None, env: dict[str, str] | None = None, ws: Path | None = None) -> bool:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td) / "home"
            _settings(home, command)
            e = {k: v for k, v in os.environ.items() if k != "WK_START_BRIEF"}
            e.update({"HOME": str(home), **(env or {})})
            with mock.patch.dict(os.environ, e, clear=True):
                return hook_bus._start_brief_elsewhere(ws)

    def test_true_when_claude_notes_start_hook_is_registered(self) -> None:
        self.assertTrue(self._check(CMD))

    def test_false_without_it(self) -> None:
        self.assertFalse(self._check(None))
        self.assertFalse(self._check('bash "$HOME/other/start.sh"'))

    def test_env_overrides(self) -> None:
        self.assertFalse(self._check(CMD, {"WK_START_BRIEF": "1"}))
        self.assertTrue(self._check(None, {"WK_START_BRIEF": "0"}))

    def test_project_settings_count(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            ws = Path(td) / "ws"
            _settings(ws, CMD)
            self.assertTrue(self._check(None, ws=ws))


class SessionStartUsesPinOnlyTests(unittest.TestCase):
    def test_session_start_asks_wk_start_for_pin_only_and_skips_the_desk_lines(self) -> None:
        calls: list[tuple[str, dict | None]] = []

        def fake(script: str, args: list[str], raw: str, timeout_s: float = 20.0, extra_env: dict | None = None):
            calls.append((script, extra_env))
            return subprocess.CompletedProcess(args=[script], returncode=0, stdout="", stderr="")

        with tempfile.TemporaryDirectory() as td:
            home = Path(td) / "home"
            _settings(home, CMD)
            ws = Path(td) / "ws"
            ws.mkdir()
            env = {k: v for k, v in os.environ.items() if k not in ("WK_START_BRIEF", "WK_HOST", "WK_CLAUDE_JOB", "WK_ENGINE")}
            env.update({"HOME": str(home), "WK_HOME": str(Path(td) / "wk"), "WK_GRAPHIFY_DEFAULT": "0"})
            store = hook_bus.StateStore(runtime_dir=Path(td) / "rt", workspace_dir=ws) if hasattr(hook_bus, "StateStore") else None
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(hook_bus, "_run_node_script", side_effect=fake):
                payload = json.dumps({"hook_event_name": "SessionStart", "source": "startup", "session_id": "s306", "cwd": str(ws)})
                kw = {"store": store} if store is not None else {}
                rc, _out, _err = hook_bus.handle_event("SessionStart", payload, **kw)
        self.assertEqual(rc, 0)
        start = [e for s, e in calls if s == "wk-start.mjs"]
        self.assertEqual(start, [{"WK_START_PIN_ONLY": "1"}])
        self.assertFalse([s for s, _ in calls if s == "wk-bridge.mjs"])


if __name__ == "__main__":
    unittest.main()
