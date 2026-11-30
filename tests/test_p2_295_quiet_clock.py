"""P2-295: the summing quiet clock and the never-started return.

The watcher runs recover every 5 minutes (cadence 300 s, so the pass-gap limit is
max(10 min, 2 x cadence + 60 s) = 660 s). Each pass adds the time since the previous
pass when that gap is within the limit; a longer gap or a clock going back adds nothing
and keeps the count; a sign of life or a new attempt restarts it. A taken task with no
heartbeat since the take, a clean worktree and nothing alive goes back to the queue
after 20 minutes of watched quiet without counting as a requeue. Everything runs in a
temporary WK_HOME.
"""
from __future__ import annotations

import json
import os
import sys
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from core.watchdog import _pass_gap_limit, main as watchdog_main, recover_hanging_tasks  # noqa: E402
from test_p2_272_lifecycle import _TempHome, _dead_pid  # noqa: E402

STEP = 300_000          # one pass every 5 minutes, as wk-watch runs it
CADENCE = 300_000
STALE = 600_000         # 10-minute stale window for the normal rule
LONG_STALE = 2_700_000  # the default 45 minutes, so the normal rule stays out of the way
NEVER_MS = 20 * 60_000


class QuietClockTests(_TempHome):
    TID = "20261129-230000-p2-295-quiet"

    def setUp(self) -> None:
        super().setUp()
        self._prev_ns = os.environ.pop("WK_NEVER_STARTED_MIN", None)

    def tearDown(self) -> None:
        if self._prev_ns is not None:
            os.environ["WK_NEVER_STARTED_MIN"] = self._prev_ns
        super().tearDown()

    # -- helpers -------------------------------------------------------------
    def _age(self, wt: Path, t_sec: float) -> None:
        for root, dirs, files in os.walk(wt):
            dirs[:] = [d for d in dirs if d != ".git"]
            for f in files:
                p = Path(root) / f
                if not p.is_symlink():
                    os.utime(p, (t_sec, t_sec))

    def _task(self, *, dirty: bool = False, heartbeat: bool = True, meta: dict | None = None) -> tuple[Path, int]:
        """A dead taken task, worktree aged one hour; heartbeat (old, at t0) unless asked otherwise."""
        wt = self.make_taken_task(self.TID, _dead_pid(), dirty=dirty)
        t0 = time.time() - 3600
        self._age(wt, t0)
        if heartbeat:
            self._heartbeat(int(t0 * 1000))
        if meta:
            self._patch_meta(meta)
        return wt, int(t0 * 1000)

    def _heartbeat(self, at_ms: int) -> None:
        hb = self.wk_home / "tasks" / self.TID / "heartbeat"
        hb.write_text("", encoding="utf-8")
        os.utime(hb, (at_ms / 1000, at_ms / 1000))

    def _patch_meta(self, fields: dict) -> None:
        p = self.wk_home / "tasks" / self.TID / "meta.json"
        m = json.loads(p.read_text(encoding="utf-8"))
        m.update(fields)
        p.write_text(json.dumps(m), encoding="utf-8")

    def _pass(self, t: int, stale: int = STALE) -> dict:
        return recover_hanging_tasks(self.wk_home, now_ms=t, task_stale_ms=stale, record_learning=False,
                                     cadence_ms=CADENCE)

    def _passes(self, start: int, end: int, stale: int = STALE) -> list[dict]:
        out, t = [], start
        while t <= end:
            out.append(self._pass(t, stale))
            t += STEP
        return out

    def _actions(self, res: dict) -> list[str]:
        return [r["action"] for r in res.get("recovered", []) if r.get("id") == self.TID]

    def _quiet(self) -> int:
        raw = json.loads((self.wk_home / "watchdog" / "task-quiet.json").read_text(encoding="utf-8"))
        return int(raw["tasks"][self.TID]["quiet_ms"])

    def _backups(self) -> list[Path]:
        return list((self.wk_home / "backups" / "worktrees").glob(self.TID + "-*"))

    # -- the gap limit ---------------------------------------------------------
    def test_gap_limit_follows_the_cadence(self) -> None:
        self.assertEqual(_pass_gap_limit(None, 300_000), 660_000)
        self.assertEqual(_pass_gap_limit(None, 30_000), 600_000)       # at least 10 minutes
        self.assertEqual(_pass_gap_limit(None, 10 * 3_600_000), 7_200_000)  # at most 2 hours
        self.assertEqual(_pass_gap_limit(660_000, None), 660_000)

    def test_cli_accepts_the_cadence_argument(self) -> None:
        from contextlib import redirect_stdout
        import io
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = watchdog_main(["recover", "--wk-home", str(self.wk_home), "--cadence-ms", "300000"])
        self.assertEqual(rc, 0, buf.getvalue())
        raw = json.loads((self.wk_home / "watchdog" / "task-quiet.json").read_text(encoding="utf-8"))
        self.assertEqual(raw["gap_limit_ms"], 660_000)

    # -- (a) requeue at 2 x (clean) and 3 x (dirty, with backup) ---------------
    def test_a_clean_task_requeued_at_two_stale_windows(self) -> None:
        wt, t0 = self._task()
        start = t0 + STALE
        runs = self._passes(start, start + 2 * STALE)   # quiet 0, 300, ..., 1200 s
        for early in runs[:-1]:
            self.assertNotIn("auto_requeued", self._actions(early), early)
        self.assertEqual(self._actions(runs[-1]), ["auto_requeued"], runs[-1])
        self.assertFalse(wt.exists())
        m = self.meta(self.TID)
        self.assertEqual(m["status"], "queued")
        self.assertEqual(m["requeue_count"], 1)

    def test_a_dirty_task_requeued_at_three_stale_windows_with_backup(self) -> None:
        wt, t0 = self._task(dirty=True)
        start = t0 + STALE
        runs = self._passes(start, start + 3 * STALE)   # quiet 0 ... 1800 s
        for early in runs[:-1]:
            self.assertNotIn("auto_requeued", self._actions(early), early)
        self.assertTrue(self._actions(runs[-1]) == ["auto_requeued"], runs[-1])
        self.assertFalse(wt.exists())
        backups = self._backups()
        self.assertEqual(len(backups), 1)
        self.assertIn("changed", (backups[0] / "changes.patch").read_text(encoding="utf-8"))
        self.assertEqual(self.meta(self.TID)["requeue_count"], 1)

    # -- (b) the count grows across passes ------------------------------------
    def test_b_count_grows_across_passes(self) -> None:
        _, t0 = self._task()
        start = t0 + STALE
        seen = []
        for t in (start, start + STEP, start + 2 * STEP, start + 3 * STEP):
            self._pass(t)
            seen.append(self._quiet())
        self.assertEqual(seen, [0, STEP, 2 * STEP, 3 * STEP])

    # -- (c) a 9-hour gap neither adds nor resets ----------------------------
    def test_c_long_gap_neither_adds_nor_resets(self) -> None:
        wt, t0 = self._task()
        start = t0 + STALE
        self._passes(start, start + 2 * STEP)           # quiet 600 s
        self.assertEqual(self._quiet(), 2 * STEP)
        wake = start + 2 * STEP + 9 * 3_600_000
        res = self._pass(wake)
        self.assertEqual(self._quiet(), 2 * STEP, "the 9 h gap adds nothing and keeps the count")
        self.assertNotIn("auto_requeued", self._actions(res), res)
        self.assertTrue(wt.is_dir())
        res = self._pass(wake + STEP)                   # 900 s
        self.assertNotIn("auto_requeued", self._actions(res), res)
        res = self._pass(wake + 2 * STEP)               # 1200 s = 2 x STALE
        self.assertEqual(self._actions(res), ["auto_requeued"], res)

    def test_c_clock_going_back_adds_nothing(self) -> None:
        _, t0 = self._task()
        start = t0 + STALE
        self._passes(start, start + STEP)
        self.assertEqual(self._quiet(), STEP)
        self._pass(start)                               # clock went back 5 minutes
        self.assertEqual(self._quiet(), STEP)

    # -- (d) a heartbeat resets the count ------------------------------------
    def test_d_heartbeat_resets_the_count(self) -> None:
        wt, t0 = self._task()
        start = t0 + STALE
        self._passes(start, start + 3 * STEP)           # quiet 900 s
        self.assertEqual(self._quiet(), 3 * STEP)
        t = start + 4 * STEP
        self._heartbeat(t - 1000)
        res = self._pass(t)
        self.assertLess(self._quiet(), STEP, "a sign of life restarts the count")
        self.assertNotIn("auto_requeued", self._actions(res), res)
        # Without the reset this pass would have reached 2 x STALE.
        res = self._pass(t + STEP)
        self.assertNotIn("auto_requeued", self._actions(res), res)
        self.assertTrue(wt.is_dir())
        self.assertEqual(self.meta(self.TID)["status"], "taken")

    # -- (e) a new attempt resets the count ----------------------------------
    def test_e_new_attempt_resets_the_count(self) -> None:
        wt, t0 = self._task()
        start = t0 + STALE
        self._passes(start, start + 3 * STEP)
        self.assertEqual(self._quiet(), 3 * STEP)
        self._patch_meta({"attempt": 2})
        res = self._pass(start + 4 * STEP)
        self.assertEqual(self._quiet(), 0)
        self.assertNotIn("auto_requeued", self._actions(res), res)
        self.assertTrue(wt.is_dir())

    # -- (f) never started --------------------------------------------------
    def test_f_never_started_requeued_after_twenty_minutes(self) -> None:
        wt, t0 = self._task(heartbeat=False)
        start = t0 + LONG_STALE
        runs = self._passes(start, start + NEVER_MS, stale=LONG_STALE)   # quiet 0 ... 1200 s
        for early in runs[:-1]:
            self.assertEqual(self._actions(early), [], early)
        self.assertEqual(self._actions(runs[-1]), ["never_started_requeued"], runs[-1])
        self.assertFalse(wt.exists())
        m = self.meta(self.TID)
        self.assertEqual(m["status"], "queued")
        self.assertEqual(int(m.get("requeue_count") or 0), 0)
        self.assertEqual(m["idle_returns"], 1)
        crossings = (self.wk_home / "bridge" / "crossings.jsonl").read_text(encoding="utf-8")
        self.assertIn('"event": "requeued"', crossings)
        self.assertNotIn("owner_question", json.dumps(runs[-1]))

    def test_f_not_requeued_when_a_heartbeat_exists(self) -> None:
        wt, t0 = self._task(heartbeat=True)
        start = t0 + LONG_STALE
        for r in self._passes(start, start + NEVER_MS + 2 * STEP, stale=LONG_STALE):
            self.assertEqual(self._actions(r), [], r)
        self.assertTrue(wt.is_dir())
        m = self.meta(self.TID)
        self.assertEqual(m["status"], "taken")
        self.assertNotIn("idle_returns", m)

    def test_f_after_five_idle_returns_the_normal_rule_applies(self) -> None:
        wt, t0 = self._task(heartbeat=False, meta={"idle_returns": 5})
        start = t0 + STALE
        runs = self._passes(start, start + 2 * STALE)   # 1200 s: never-started time and 2 x STALE
        for early in runs[:-1]:
            self.assertNotIn("auto_requeued", self._actions(early), early)
        acts = self._actions(runs[-1])
        self.assertEqual(acts, ["auto_requeued"], runs[-1])
        self.assertNotIn("never_started_requeued", acts)
        m = self.meta(self.TID)
        self.assertEqual(m["requeue_count"], 1)
        self.assertEqual(m["idle_returns"], 5)

    def test_f_held_task_left_alone(self) -> None:
        wt, t0 = self._task(heartbeat=False)
        (self.wk_home / "tasks" / self.TID / "hold").write_text("{}", encoding="utf-8")
        start = t0 + LONG_STALE
        for r in self._passes(start, start + NEVER_MS + 2 * STEP, stale=LONG_STALE):
            self.assertNotIn("never_started_requeued", self._actions(r), r)
            self.assertNotIn("auto_requeued", self._actions(r), r)
        self.assertTrue(wt.is_dir())
        m = self.meta(self.TID)
        self.assertEqual(m["status"], "taken")
        self.assertNotIn("idle_returns", m)

    # -- (g) an old-shape state file -----------------------------------------
    def test_g_old_shape_state_file_does_not_crash(self) -> None:
        wt, t0 = self._task()
        wd = self.wk_home / "watchdog"
        wd.mkdir(parents=True, exist_ok=True)
        (wd / "task-quiet.json").write_text(json.dumps({"tasks": {self.TID: {"quiet_since": t0}}}), encoding="utf-8")
        res = self._pass(t0 + STALE)
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self._quiet(), 0)
        self._pass(t0 + STALE + STEP)
        self.assertEqual(self._quiet(), STEP)
        for junk in ("[]", "not json", json.dumps({"last_pass_ms": "x", "tasks": {self.TID: {"quiet_ms": "y"}}})):
            (wd / "task-quiet.json").write_text(junk, encoding="utf-8")
            self.assertTrue(self._pass(t0 + STALE + 2 * STEP).get("ok"))
        self.assertTrue(wt.is_dir())


if __name__ == "__main__":
    unittest.main()
