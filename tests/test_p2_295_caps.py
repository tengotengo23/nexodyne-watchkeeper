"""P2-295 parts D and G: the hourly chain cap (chain_cap_per_hour) and the daily cap (max_tasks_per_day) are read
the same way by bin/wk-bridge.mjs and core/hook_bus.py, and 0 means no cap everywhere. Temporary WK_HOME only;
no model, no network.
"""
from __future__ import annotations

import datetime as dt
import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from core import hook_bus  # noqa: E402
from test_p2_279_gemini_chain import _ChainBase, _payload  # noqa: E402

# 0, 12, 1000 and bad values (out of range, wrong type, bool, float, missing).
CASES = [0, 12, 1000, 1001, -1, "x", True, 2.5, None, "12"]
MISSING = "__missing__"


def _node_caps(cases: list) -> list[dict]:
    """Ask bin/wk-bridge.mjs (chainCapOf, dayCapOf) for every case in one Node run (argv[1] is a placeholder so the
    module does not see its own path there and run its CLI)."""
    script = (
        "const m = await import(process.argv[2]);"
        "const cases = JSON.parse(process.argv[3]);"
        "const out = cases.map(v => { const c = v === '__missing__' ? {} : { chain_cap_per_hour: v, max_tasks_per_day: v };"
        " return { chain: m.chainCapOf(c), day: m.dayCapOf(c) }; });"
        "process.stdout.write(JSON.stringify(out));"
    )
    r = subprocess.run(["node", "--input-type=module", "-e", script, "p295-caps", str(ROOT / "bin" / "wk-bridge.mjs"), json.dumps(cases)],
                       capture_output=True, text=True, timeout=60, env={"PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", "WK_HOME": "/nonexistent-p295"})
    if r.returncode != 0:
        raise AssertionError(r.stderr)
    return json.loads(r.stdout)


def _py_caps(v) -> dict:
    cfg = {} if v == MISSING else {"chain_cap_per_hour": v, "max_tasks_per_day": v}
    with mock.patch.object(hook_bus, "_gemini_config", return_value=cfg):
        return {"chain": hook_bus._bridge_chain_cap(), "day": hook_bus._gemini_day_cap()}


class CapsAgreeTests(unittest.TestCase):
    def test_node_and_python_give_the_same_caps(self) -> None:
        cases = CASES + [MISSING]
        node = _node_caps(cases)
        for v, n in zip(cases, node):
            with self.subTest(value=v):
                self.assertEqual(_py_caps(v), n)

    def test_the_rule_itself(self) -> None:
        self.assertEqual(_py_caps(0), {"chain": 0, "day": 0})
        self.assertEqual(_py_caps(12), {"chain": 12, "day": 12})
        self.assertEqual(_py_caps(1000), {"chain": 1000, "day": 1000})
        for bad in (1001, -1, "x", True, 2.5, None, "12", MISSING):
            with self.subTest(value=bad):
                self.assertEqual(_py_caps(bad), {"chain": 12, "day": 0}, "bad values give the defaults: 12 an hour, no daily cap")

    def test_the_shipped_config_has_the_default_chain_cap(self) -> None:
        cfg = json.loads((ROOT / "config" / "gemini.json").read_text(encoding="utf-8"))
        self.assertEqual(cfg.get("chain_cap_per_hour"), 12)


class NoCapMeansNoCapTests(_ChainBase):
    def test_the_desk_still_offers_after_12_takes_today_when_the_daily_cap_is_0(self) -> None:
        cfg = dict(hook_bus._gemini_config(), max_tasks_per_day=0)
        now = dt.datetime.now().astimezone().isoformat()
        for i in range(12):
            self.task(f"20261125-08{i:02d}00-taken", status="merged", taken_at=now)
        self.task("20261125-090000-next")
        with mock.patch.object(hook_bus, "_gemini_config", return_value=cfg):
            self.assertIn("(20261125-090000-next)", hook_bus._bridge_stop_reason_ag(_payload()))

    def test_chain_cap_0_means_no_hourly_cap(self) -> None:
        cfg = dict(hook_bus._gemini_config(), chain_cap_per_hour=0)
        self.task("20261125-090000-only")
        with mock.patch.object(hook_bus, "_gemini_config", return_value=cfg):
            got = [hook_bus._bridge_stop_reason_ag(_payload()) for _ in range(20)]
        self.assertTrue(all(got), "with chain_cap_per_hour 0 every offer goes through")

    def test_chain_cap_12_stops_the_13th_offer(self) -> None:
        cfg = dict(hook_bus._gemini_config(), chain_cap_per_hour=12)
        self.task("20261125-090000-only")
        with mock.patch.object(hook_bus, "_gemini_config", return_value=cfg):
            got = [bool(hook_bus._bridge_stop_reason_ag(_payload())) for _ in range(13)]
        self.assertEqual(got, [True] * 12 + [False])


if __name__ == "__main__":
    unittest.main()
