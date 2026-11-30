"""P2-295 fix round A, finding A-M3: a planned run's steps are queued with `--merge ask`, so the queue's automatic merge
never merges a step before the run passes. Builds on the Runs set-up of tests/test_dag_orchestrator.py (temp HOME and
WK_HOME, a temp git repository, a stub model); nothing touches the real ~/.wk."""
from __future__ import annotations

import json
import os
import stat
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import tests.test_dag_orchestrator as base  # noqa: E402  (a module object: its test classes are not collected here)

dag = base.dag


class DagStepsAsk(unittest.TestCase):
    setUp = base.Runs.setUp
    _stub = base.Runs._stub
    _ok_stub = base.Runs._ok_stub
    _runner = base.Runs._runner

    def test_queued_step_is_merge_ask(self):
        bindir = self.tmp / "stubbin"
        bindir.mkdir()
        agy = bindir / "agy"
        agy.write_text("#!/bin/sh\nexit 1\n")
        agy.chmod(agy.stat().st_mode | stat.S_IXUSR)
        self.env["PATH"] = f"{bindir}{os.pathsep}{self.env.get('PATH', '')}"
        self._ok_stub()
        r = self._runner()
        man = r.plan("Add notes", self.repo, use_model=False)
        man["nodes"] = [base._node("lite", ["notes/**"], provider="gemini", model="gemini-3-pro", verifyCmd="test -d notes")]
        man["waves"] = [["lite"]]
        man["steps"] = {"lite": {"state": "planned"}}
        dag._write_json(self.wk / "dag" / man["id"] / "manifest.json", man)
        out = r.run(man["id"])
        st = out["steps"]["lite"]
        self.assertEqual(st["state"], "queued", out.get("message"))
        meta = json.loads((self.wk / "tasks" / st["taskId"] / "meta.json").read_text())
        self.assertEqual(meta.get("merge"), "ask", "a planned run's step must not be merged by the queue on its own")
        self.assertTrue(meta.get("start_base"), "the step carries the run's own base")


if __name__ == "__main__":
    unittest.main()
