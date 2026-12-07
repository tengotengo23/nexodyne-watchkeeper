"""P2-305 INT (review of R1, should-fix 2): what the safety check (bin/wk-hook.mjs) wrote about its own failures.

In the owner's tabs a check that itself fails (a file that cannot load, not a deny) is logged and let through for seven days after
its first run on this Mac (PLAN R1); inside a job, and after that week, it blocks. The start date is in ~/.wk/hook-first-run and
every failure is one line in ~/.wk/logs/hook-errors.log. This module reads both, so that the doctor and the start of a tab can
show the owner when calls went through unchecked. Read-only, standard library only, never raises; only dates and counts leave it.
"""

from __future__ import annotations

import datetime as dt
import re
from pathlib import Path
from typing import Any

GRACE_DAYS = 7  # the same number as bin/wk-hook.mjs (a test keeps the two equal)
TAIL_BYTES = 262144  # the end of the log is enough: a line is at most a few hundred bytes
_UNCHECKED = re.compile(r"^(\S+) \S+ tab: the check failed \(.*\); allowed, first week until \d{4}-\d\d-\d\d$")
_BLOCKED = re.compile(r"^(\S+) \S+ (?:tab|job): the check failed \(.*\); blocked$")


def _stamp(text: str) -> dt.datetime | None:
    try:
        t = dt.datetime.fromisoformat(text.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)


def first_week(wk_home: Path, now: dt.datetime | None = None) -> dict[str, Any]:
    """The first week of the safety check on this Mac, by the rule of bin/wk-hook.mjs.

    state: "none" (the check has not run yet), "running" (a failed check in a tab is logged and let through until "end"),
    "over" (it blocks since "end") or "unreadable" (the start date cannot be read or lies more than a day ahead: it blocks).
    """
    now = now or dt.datetime.now(dt.timezone.utc)
    try:
        text = (wk_home / "hook-first-run").read_text(encoding="utf-8")
    except FileNotFoundError:
        return {"state": "none", "end": None}
    except (OSError, ValueError):
        return {"state": "unreadable", "end": None}
    start = _stamp(text)
    if start is None or start > now + dt.timedelta(days=1):
        return {"state": "unreadable", "end": None}
    end = start + dt.timedelta(days=GRACE_DAYS)
    return {"state": "running" if now < end else "over", "end": end.astimezone(dt.timezone.utc).strftime("%Y-%m-%d")}


def failed_checks(wk_home: Path, hours: float, now: dt.datetime | None = None) -> dict[str, Any]:
    """Counts from the last `hours` of ~/.wk/logs/hook-errors.log: "unchecked" calls (the check failed in a tab in its first week
    and the call went through), "blocked" ones (the check failed and blocked), and the time of the last unchecked call."""
    now = now or dt.datetime.now(dt.timezone.utc)
    out: dict[str, Any] = {"unchecked": 0, "blocked": 0, "last_unchecked": None, "log": str(wk_home / "logs" / "hook-errors.log")}
    try:
        with open(wk_home / "logs" / "hook-errors.log", "rb") as fh:
            fh.seek(0, 2)
            size = fh.tell()
            fh.seek(max(0, size - TAIL_BYTES))
            lines = fh.read().decode("utf-8", "replace").splitlines()
        if size > TAIL_BYTES:
            lines = lines[1:]  # the first line of the tail may be cut
    except (OSError, ValueError):
        return out
    since = now - dt.timedelta(hours=hours)
    for line in lines:
        for key, pattern in (("unchecked", _UNCHECKED), ("blocked", _BLOCKED)):
            m = pattern.match(line)
            if not m:
                continue
            at = _stamp(m.group(1))
            if at is None or at < since or at > now + dt.timedelta(days=1):
                continue
            out[key] += 1
            if key == "unchecked" and (out["last_unchecked"] is None or at > out["last_unchecked"]):
                out["last_unchecked"] = at
    if out["last_unchecked"] is not None:
        out["last_unchecked"] = out["last_unchecked"].astimezone(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    return out
