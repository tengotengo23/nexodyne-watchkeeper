"""P2-305 INT (review of R1, should-fixes 1 to 3): what the owner is shown about the safety check.

- The doctor's tabs line reads the enabledPlugins key of the project's .claude/settings.json and settings.local.json too, and a
  more specific file wins, entry by entry.
- A new doctor line names the node the safety check starts with (bin/wk-hook.sh is asked), here and in a Claude Code opened as
  an app; no node at all fails the doctor.
- A new doctor line says until when a failed check is only logged in the owner's tabs (PLAN R1's first week) and counts the calls
  that went through unchecked; any such call fails the doctor, and the start of the next tab shows a warning.
Temporary HOME, WK_HOME and project only; nothing starts claude, agy or Antigravity."""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from core import hook_bus, safety_log, wk_cli  # noqa: E402
from test_p2_295_start_lines import _Base  # noqa: E402
from test_r1_safety_check import _TempHome  # noqa: E402

LONG = "sk-ant-" + "Q" * 40  # a made-up token: never written out whole
KEY = "watchkeeper@nexodyne"
USER = "~/.claude/settings.json"
SHARED = "this project's .claude/settings.json"
LOCAL = "this project's .claude/settings.local.json"
ON = "safety check ON in your Claude tabs "
OFF = "safety check OFF in your Claude tabs "
NOW = dt.datetime(2026, 12, 7, 12, 0, 0, tzinfo=dt.timezone.utc)


def iso(when: dt.datetime) -> str:
    """A stamp as bin/wk-hook.mjs writes it (new Date().toISOString())."""
    return when.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + "000Z"


def unchecked(when: dt.datetime, event: str = "PreToolUse", what: str = "test crash (WK_HOOK_TEST_CRASH=1)") -> str:
    return f"{iso(when)} {event} tab: the check failed ({what}); allowed, first week until {(when + dt.timedelta(days=3)).strftime('%Y-%m-%d')}"


def blocked(when: dt.datetime, where: str = "tab", what: str = "boom") -> str:
    return f"{iso(when)} PreToolUse {where}: the check failed ({what}); blocked"


def write_log(wk: Path, lines: list[str]) -> Path:
    f = wk / "logs" / "hook-errors.log"
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text("".join(line + "\n" for line in lines), encoding="utf-8")
    return f


def make_root(base: Path, name: str = "watchkeeper") -> Path:
    """A stand-in plugin folder: the real hooks/hooks.json, a plugin.json, and stand-ins for the files the lines look at."""
    root = Path(tempfile.mkdtemp(prefix="plugin-", dir=base))
    (root / ".claude-plugin").mkdir()
    (root / ".claude-plugin" / "plugin.json").write_text(json.dumps({"name": name}), encoding="utf-8")
    (root / "bin").mkdir()
    (root / "bin" / "wk-hook.mjs").write_text("// stand-in\n", encoding="utf-8")
    (root / "hooks").mkdir()
    (root / "hooks" / "hooks.json").write_text((ROOT / "hooks" / "hooks.json").read_text(encoding="utf-8"), encoding="utf-8")
    return root


class ProjectSettings(_TempHome):
    def setUp(self) -> None:
        super().setUp()
        self.root = make_root(self.base)

    def put(self, where: str, data) -> None:
        f = {"user": self.home / ".claude" / "settings.json", "shared": self.proj / ".claude" / "settings.json",
             "local": self.proj / ".claude" / "settings.local.json"}[where]
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")

    def tabs(self, project: Path | None = None) -> dict:
        return wk_cli.safety_check_lines(home=self.home, root=self.root, project=self.proj if project is None else project)[0]

    def test_without_project_files_the_line_reads_as_before(self) -> None:
        self.assertEqual(self.tabs()["detail"], OFF + "(there is no ~/.claude/settings.json, so no plugin is enabled)")
        self.put("user", {"enabledPlugins": {KEY: True}})
        self.assertEqual(self.tabs(), {"name": "safety_check_tabs", "ok": True, "status": "on", "mark": "ON", "detail": ON + f"({KEY} is enabled in {USER})"})
        self.put("user", {"enabledPlugins": {KEY: False}})
        self.assertEqual(self.tabs()["detail"], OFF + f"(the watchkeeper plugin is not enabled in {USER})")
        self.put("user", "{ not json")
        self.assertEqual(self.tabs()["detail"], OFF + f"({USER} could not be read (JSONDecodeError))")

    def test_a_project_file_enables_it_for_this_project(self) -> None:
        self.put("shared", {"enabledPlugins": {KEY: True}})
        self.assertEqual(self.tabs(), {"name": "safety_check_tabs", "ok": True, "status": "on", "mark": "ON",
                                       "detail": ON + f"({KEY} is enabled in {SHARED}, so in this project's tabs only)"})
        # the doctor without a project (the old call) does not read it
        self.assertEqual(wk_cli.safety_check_lines(home=self.home, root=self.root)[0]["detail"], OFF + "(there is no ~/.claude/settings.json, so no plugin is enabled)")

    def test_the_local_file_enables_it_for_this_project(self) -> None:
        self.put("local", {"enabledPlugins": {KEY: True}})
        self.assertEqual(self.tabs()["detail"], ON + f"({KEY} is enabled in {LOCAL}, so in this project's tabs only)")
        self.put("user", {"enabledPlugins": {"other@m": True}})
        self.assertEqual(self.tabs()["detail"], ON + f"({KEY} is enabled in {LOCAL}, so in this project's tabs only)")

    def test_a_more_specific_file_wins(self) -> None:
        on, off = {"enabledPlugins": {KEY: True}}, {"enabledPlugins": {KEY: False}}
        self.put("user", on)
        self.put("local", off)
        self.assertEqual(self.tabs(), {"name": "safety_check_tabs", "ok": True, "status": "off", "mark": "OFF",
                                       "detail": OFF + f"({KEY} is switched off in {LOCAL}, which goes before {USER})"})
        self.put("shared", off)
        self.put("local", on)  # user on, project off, local on again: on
        self.assertEqual(self.tabs()["detail"], ON + f"({KEY} is enabled in {USER})")
        self.put("local", {})  # user on, project off
        self.assertEqual(self.tabs()["detail"], OFF + f"({KEY} is switched off in {SHARED}, which goes before {USER})")
        self.put("user", {})
        self.put("shared", on)
        self.put("local", off)  # project on, local off
        self.assertEqual(self.tabs()["detail"], OFF + f"({KEY} is switched off in {LOCAL}, which goes before {SHARED})")

    def test_entries_are_decided_one_by_one_and_other_plugins_do_not_count(self) -> None:
        self.put("user", {"enabledPlugins": {"watchkeeper@a": True}})
        self.put("shared", {"enabledPlugins": {"watchkeeper@b": False, "watchkeeper-usage@m": True, "my-watchkeeper@m": True}})
        self.assertEqual(self.tabs()["detail"], ON + f"(watchkeeper@a is enabled in {USER})")
        self.put("user", {"enabledPlugins": {"watchkeeper@a": "true"}})  # not a true or false value: no entry
        self.assertEqual(self.tabs()["detail"], OFF + f"(the watchkeeper plugin is not enabled in {USER} or in this project's .claude settings)")
        self.put("shared", {"enabledPlugins": ["watchkeeper@a"]})
        self.assertEqual(self.tabs()["status"], "off")

    def test_nothing_enables_it_and_project_files_exist(self) -> None:
        self.put("shared", {"permissions": {"allow": ["Read"]}})
        self.assertEqual(self.tabs()["detail"], OFF + "(there is no ~/.claude/settings.json, and this project's .claude settings do not enable the watchkeeper plugin)")
        self.put("user", "{ not json")
        self.assertEqual(self.tabs()["detail"], OFF + f"({USER} could not be read (JSONDecodeError), and this project's .claude settings do not enable the watchkeeper plugin)")
        self.put("user", {"enabledPlugins": {}})
        self.assertEqual(self.tabs()["detail"], OFF + f"(the watchkeeper plugin is not enabled in {USER} or in this project's .claude settings)")

    def test_a_project_file_that_cannot_be_read_is_named(self) -> None:
        self.put("user", {"enabledPlugins": {KEY: True}})
        self.put("shared", "{ not json")
        self.assertEqual(self.tabs()["detail"], ON + f"({KEY} is enabled in {USER}; {SHARED} could not be read (JSONDecodeError))")
        self.put("user", {})
        self.put("local", "[1, 2")
        self.assertEqual(self.tabs()["detail"], OFF + f"(the watchkeeper plugin is not enabled in {USER} or in this project's .claude settings; "
                                                      f"{SHARED} could not be read (JSONDecodeError); {LOCAL} could not be read (JSONDecodeError))")

    def test_only_enabled_plugins_is_read_from_the_project_files(self) -> None:
        for where in ("shared", "local"):
            self.put(where, {"env": {"SOME_TOKEN": LONG}, "apiKeyHelper": f"echo {LONG}", "enabledPlugins": {KEY: True, f"watchkeeper@{LONG}": "x"}})
        text = json.dumps(wk_cli.safety_check_lines(home=self.home, root=self.root, project=self.proj))
        self.assertNotIn("QQQQ", text)
        self.assertNotIn("SOME_TOKEN", text)
        self.assertIn("is enabled in this project's .claude/settings.local.json, so in this project's tabs only", text)  # the more specific of the two

    def test_the_home_folder_as_the_project_is_not_read_twice(self) -> None:
        self.put("user", {"enabledPlugins": {KEY: True}})
        self.assertEqual(self.tabs(project=self.home)["detail"], ON + f"({KEY} is enabled in {USER})")
        (self.home / ".claude" / "settings.local.json").write_text(json.dumps({"enabledPlugins": {KEY: False}}), encoding="utf-8")
        self.assertEqual(self.tabs(project=self.home)["detail"], OFF + f"({KEY} is switched off in {LOCAL}, which goes before {USER})")

    def test_the_plugins_own_name_is_used(self) -> None:
        self.put("shared", {"enabledPlugins": {"wk-dev@local": True, KEY: False}})
        self.assertEqual(self.tabs()["status"], "off")
        line = wk_cli.safety_check_lines(home=self.home, root=make_root(self.base, name="wk-dev"), project=self.proj)[0]
        self.assertEqual(line["detail"], ON + f"(wk-dev@local is enabled in {SHARED}, so in this project's tabs only)")


@unittest.skipIf(os.name == "nt", "bin/wk-hook.sh needs /bin/sh; on Windows the line says it was not looked at")
class NodeLine(_TempHome):
    def setUp(self) -> None:
        super().setUp()
        self.root = make_root(self.base)
        self.places = [self.base / "fixed" / d / "node" for d in ("a", "b", "c")]
        src = (ROOT / "bin" / "wk-hook.sh").read_text(encoding="utf-8")
        first, last = " /opt/homebrew/bin/node /usr/local/bin/node ", " /usr/bin/node)"
        self.assertEqual((src.count(first), src.count(last)), (1, 1))
        src = src.replace(first, f' "{self.places[0]}" "{self.places[1]}" ').replace(last, f' "{self.places[2]}")')
        (self.root / "bin" / "wk-hook.sh").write_text(src, encoding="utf-8")
        self.app = self.base / "app-path"  # stands for the PATH of an app that was not started from a shell
        self.app.mkdir()

    def node(self, where: Path) -> Path:
        where.parent.mkdir(parents=True, exist_ok=True)
        where.write_text("#!/bin/sh\necho stand-in\n", encoding="utf-8")
        where.chmod(0o755)
        return where

    def line(self, **env: str) -> dict:
        return wk_cli.safety_check_node_line(root=self.root, env={"HOME": str(self.home), **env}, app_path=str(self.app))

    def test_no_node_anywhere_fails_the_doctor(self) -> None:
        self.assertEqual(self.line(PATH="/nonexistent"), {
            "name": "safety_check_node", "ok": False,
            "detail": "no Node.js was found for the safety check, so every tool call is blocked: install Node.js 20 or newer (nodejs.org) or set WK_NODE"})
        self.assertEqual(self.line(PATH="/nonexistent", WK_NODE=str(self.base / "missing" / "node"))["ok"], False)

    def test_a_node_that_only_this_shell_finds_is_a_warning(self) -> None:
        mine = self.node(self.base / "shell-path" / "node")
        warn = (f"the safety check starts with {mine}, which only this shell's PATH or WK_NODE finds: a Claude Code opened as an app or from an IDE "
                "may find no node, and then every tool call is blocked. Install Node.js with Homebrew or from nodejs.org")
        self.assertEqual(self.line(PATH=str(mine.parent)), {"name": "safety_check_node", "ok": True, "detail": warn, "mark": "WARN"})
        self.assertEqual(self.line(PATH="/nonexistent", WK_NODE=str(mine)), {"name": "safety_check_node", "ok": True, "detail": warn, "mark": "WARN"})

    def test_a_node_at_a_usual_place_is_found_by_an_app_too(self) -> None:
        fixed = self.node(self.places[1])
        self.assertEqual(self.line(PATH="/nonexistent"), {"name": "safety_check_node", "ok": True,
                                                         "detail": f"the safety check starts with {fixed}, also in a Claude Code opened as an app"})
        mine = self.node(self.base / "shell-path" / "node")
        self.assertEqual(self.line(PATH=str(mine.parent)), {"name": "safety_check_node", "ok": True,
                                                           "detail": f"the safety check starts with {mine} here, and with {fixed} in a Claude Code opened as an app"})
        # a node on the app's own PATH counts as well, and comes before the usual places
        on_app_path = self.node(self.app / "node")
        self.assertEqual(self.line(PATH="/nonexistent")["detail"],
                         f"the safety check starts with {fixed} here, and with {on_app_path} in a Claude Code opened as an app")
        self.assertEqual(self.line(PATH=str(self.app))["detail"], f"the safety check starts with {on_app_path}, also in a Claude Code opened as an app")
        # ~/.volta/bin is one of the usual places
        fixed.unlink()
        on_app_path.unlink()
        volta = self.node(self.home / ".volta" / "bin" / "node")
        self.assertEqual(self.line(PATH="/nonexistent")["detail"], f"the safety check starts with {volta}, also in a Claude Code opened as an app")

    def test_a_missing_starter_or_a_bare_node_in_hooks_json_fails_the_doctor(self) -> None:
        self.node(self.places[0])
        (self.root / "bin" / "wk-hook.sh").unlink()
        self.assertEqual(self.line(PATH="/nonexistent"), {"name": "safety_check_node", "ok": False,
                                                         "detail": "bin/wk-hook.sh is missing: the safety check cannot start, so every tool call is blocked"})
        hooks = self.root / "hooks" / "hooks.json"
        text = hooks.read_text(encoding="utf-8")
        old = '/bin/sh \\"${CLAUDE_PLUGIN_ROOT}/bin/wk-hook.sh\\" PreToolUse'
        self.assertEqual(text.count(old), 1)
        hooks.write_text(text.replace(old, 'node \\"${CLAUDE_PLUGIN_ROOT}/bin/wk-hook.mjs\\" PreToolUse'), encoding="utf-8")
        self.assertEqual(self.line(PATH="/nonexistent"), {
            "name": "safety_check_node", "ok": False,
            "detail": "hooks/hooks.json does not start the safety check through bin/wk-hook.sh, so its node is found through PATH alone"})
        hooks.write_text("{ not json", encoding="utf-8")
        self.assertEqual(self.line(PATH="/nonexistent")["ok"], False)

    def test_the_starter_is_asked_with_home_path_and_wk_node_alone(self) -> None:
        seen = self.base / "starter-env.txt"
        (self.root / "bin" / "wk-hook.sh").write_text(f'/usr/bin/env >> "{seen}"\necho /stand-in/node\n', encoding="utf-8")
        line = self.line(PATH="/usr/bin:/bin", WK_NODE="/stand-in/wk-node", SOME_TOKEN=LONG, CLAUDE_CODE_OAUTH_TOKEN=LONG, WK_HOME=str(self.wk))
        self.assertEqual(line["detail"], "the safety check starts with /stand-in/node, also in a Claude Code opened as an app")
        text = seen.read_text(encoding="utf-8")
        names = {row.split("=", 1)[0] for row in text.splitlines() if "=" in row}
        self.assertNotIn("QQQQ", text)
        self.assertTrue({"HOME", "PATH"} <= names, names)
        self.assertTrue(names <= {"HOME", "PATH", "WK_NODE", "PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"}, names)
        self.assertIn(f"PATH={self.app}", text.splitlines())  # the second question: an app's PATH, and no WK_NODE
        self.assertEqual(text.count("WK_NODE=/stand-in/wk-node"), 1)

    def test_the_real_plugin(self) -> None:
        line = wk_cli.safety_check_node_line()
        self.assertEqual((line["name"], line["ok"]), ("safety_check_node", True), line)
        self.assertRegex(line["detail"], r"^the safety check starts with /")


class SafetyLog(_TempHome):
    def marker(self, text: str) -> None:
        (self.wk / "hook-first-run").write_text(text, encoding="utf-8")

    def test_the_first_week(self) -> None:
        self.assertEqual(safety_log.first_week(self.wk, NOW), {"state": "none", "end": None})
        self.marker(iso(NOW - dt.timedelta(days=2)) + "\n")
        self.assertEqual(safety_log.first_week(self.wk, NOW), {"state": "running", "end": "2026-12-12"})
        self.marker(iso(NOW - dt.timedelta(days=7, seconds=-1)) + "\n")
        self.assertEqual(safety_log.first_week(self.wk, NOW)["state"], "running")
        self.marker(iso(NOW - dt.timedelta(days=7)) + "\n")
        self.assertEqual(safety_log.first_week(self.wk, NOW), {"state": "over", "end": "2026-12-07"})
        self.marker(iso(NOW - dt.timedelta(days=30)) + "\n")
        self.assertEqual(safety_log.first_week(self.wk, NOW), {"state": "over", "end": "2026-11-14"})
        # a start date up to a day ahead still counts (a clock that was set back); further ahead it cannot be trusted
        self.marker(iso(NOW + dt.timedelta(hours=23)) + "\n")
        self.assertEqual(safety_log.first_week(self.wk, NOW)["state"], "running")
        for bad in (iso(NOW + dt.timedelta(days=2)) + "\n", "", "soon\n", "9999-99-99T00:00:00.000Z\n"):
            self.marker(bad)
            self.assertEqual(safety_log.first_week(self.wk, NOW), {"state": "unreadable", "end": None}, bad)
        (self.wk / "hook-first-run").unlink()
        (self.wk / "hook-first-run").mkdir()
        self.assertEqual(safety_log.first_week(self.wk, NOW), {"state": "unreadable", "end": None})
        self.assertEqual(safety_log.first_week(self.wk)["state"], "unreadable")  # the clock is read when no time is given

    def test_the_same_number_of_days_as_the_hook(self) -> None:
        m = re.search(r"^const DAY = 86400000, GRACE_DAYS = (\d+);$", (ROOT / "bin" / "wk-hook.mjs").read_text(encoding="utf-8"), re.M)
        self.assertIsNotNone(m, "bin/wk-hook.mjs names GRACE_DAYS")
        self.assertEqual(int(m.group(1)), safety_log.GRACE_DAYS)
        self.assertEqual(safety_log.GRACE_DAYS, 7, "PLAN R1: seven days")

    def test_counts(self) -> None:
        log = str(self.wk / "logs" / "hook-errors.log")
        self.assertEqual(safety_log.failed_checks(self.wk, 24, NOW), {"unchecked": 0, "blocked": 0, "last_unchecked": None, "log": log})
        ago = lambda **kw: NOW - dt.timedelta(**kw)  # noqa: E731
        write_log(self.wk, [
            unchecked(ago(days=8)),
            unchecked(ago(hours=30), event="Stop"),
            blocked(ago(hours=3), "job"),
            unchecked(ago(hours=2)),
            blocked(ago(hours=1), "tab"),
            f"{iso(ago(minutes=50))} Stop tab: the check failed (boom); allowed, a failure already blocked this stop once",
            f"{iso(ago(minutes=40))} Stop extras: python3 hook_bus.py exited 1 (boom); the stop goes on without them",
            f"{iso(ago(minutes=30))} hook_bus Stop extras: RuntimeError: boom",
            # the error's own words cannot turn one kind into the other: the end of the line decides, and "job" is never unchecked
            f"{iso(ago(minutes=20))} PreToolUse tab: the check failed (x); allowed, first week until 2026-01-01); blocked",
            f"{iso(ago(minutes=10))} PreToolUse job: the check failed (x); allowed, first week until 2026-12-31",
            "not a line of the log",
            "9999-99-99T00:00:00.000Z PreToolUse tab: the check failed (x); allowed, first week until 2026-12-31",
            unchecked(NOW + dt.timedelta(days=3)),
            "",
        ])
        self.assertEqual(safety_log.failed_checks(self.wk, 24, NOW), {"unchecked": 1, "blocked": 3, "last_unchecked": "2026-12-07 10:00 UTC", "log": log})
        self.assertEqual(safety_log.failed_checks(self.wk, 24 * 7, NOW), {"unchecked": 2, "blocked": 3, "last_unchecked": "2026-12-07 10:00 UTC", "log": log})
        self.assertEqual(safety_log.failed_checks(self.wk, 24 * 9, NOW)["unchecked"], 3)
        self.assertEqual(safety_log.failed_checks(self.wk, 1.5, NOW), {"unchecked": 0, "blocked": 2, "last_unchecked": None, "log": log})

    def test_a_long_log_is_read_from_its_end_and_nothing_raises(self) -> None:
        old = [unchecked(NOW - dt.timedelta(days=20, seconds=i)) for i in range(3000)]  # about 370 KB of old lines
        f = write_log(self.wk, old + [unchecked(NOW - dt.timedelta(hours=1)), blocked(NOW - dt.timedelta(minutes=5))])
        self.assertGreater(f.stat().st_size, safety_log.TAIL_BYTES)
        got = safety_log.failed_checks(self.wk, 24, NOW)
        self.assertEqual((got["unchecked"], got["blocked"], got["last_unchecked"]), (1, 1, "2026-12-07 11:00 UTC"))
        f.unlink()
        f.mkdir()
        self.assertEqual(safety_log.failed_checks(self.wk, 24, NOW)["unchecked"], 0)
        f.rmdir()
        f.write_bytes(b"\xff\xfe\x00 not text\n" + (unchecked(NOW - dt.timedelta(hours=1)) + "\n").encode())
        self.assertEqual(safety_log.failed_checks(self.wk, 24, NOW)["unchecked"], 1)


class WeekLine(_TempHome):
    def line(self) -> dict:
        return wk_cli.safety_check_week_line(self.wk)

    def now(self, **ago) -> dt.datetime:
        return dt.datetime.now(dt.timezone.utc) - dt.timedelta(**ago)

    def test_the_line(self) -> None:
        none = "no call went through unchecked in the last 7 days"
        self.assertEqual(self.line(), {"name": "safety_check_first_week", "ok": True, "detail": f"the safety check has not run on this Mac yet; {none}"})
        start = self.now(days=1)
        (self.wk / "hook-first-run").write_text(iso(start) + "\n", encoding="utf-8")
        end = (start + dt.timedelta(days=7)).strftime("%Y-%m-%d")
        week = f"first week, until {end}: in your tabs a check that itself fails is logged and let through with a warning; after that it blocks"
        self.assertEqual(self.line(), {"name": "safety_check_first_week", "ok": True, "detail": f"{week}; {none}"})
        self.assertEqual(wk_cli.safety_check_week_line(), self.line(), "without a folder it reads WK_HOME")

        last = self.now(hours=2)
        log = write_log(self.wk, [unchecked(self.now(days=9)), unchecked(last)])
        stamp = last.strftime("%Y-%m-%d %H:%M UTC")
        self.assertEqual(self.line(), {"name": "safety_check_first_week", "ok": False,
                                       "detail": f"{week}; 1 call went through unchecked in the last 7 days, the last on {stamp} ({log})"})
        write_log(self.wk, [unchecked(self.now(days=3)), unchecked(last), blocked(self.now(hours=1), "job")])
        self.assertEqual(self.line()["detail"], f"{week}; 2 calls went through unchecked in the last 7 days, the last on {stamp} ({log}); the check failed and blocked 1 time")
        write_log(self.wk, [blocked(self.now(hours=3)), blocked(self.now(hours=1), "job")])
        self.assertEqual(self.line(), {"name": "safety_check_first_week", "ok": True, "detail": f"{week}; {none}; the check failed and blocked 2 times"})

    def test_after_the_week_and_with_a_start_date_that_cannot_be_read(self) -> None:
        start = self.now(days=10)
        (self.wk / "hook-first-run").write_text(iso(start) + "\n", encoding="utf-8")
        end = (start + dt.timedelta(days=7)).strftime("%Y-%m-%d")
        self.assertEqual(self.line()["detail"], f"a check that itself fails blocks (its first week ended on {end}); no call went through unchecked in the last 7 days")
        write_log(self.wk, [unchecked(self.now(days=4))])  # let through on the week's last day: shown for seven days more
        self.assertEqual(self.line()["ok"], False)
        self.assertRegex(self.line()["detail"], r"^a check that itself fails blocks \(its first week ended on .*\); 1 call went through unchecked in the last 7 days, ")
        (self.wk / "hook-first-run").write_text("soon\n", encoding="utf-8")
        (self.wk / "logs" / "hook-errors.log").unlink()
        self.assertEqual(self.line(), {"name": "safety_check_first_week", "ok": True,
                                       "detail": "a check that itself fails blocks (the start date of its first week cannot be read); no call went through unchecked in the last 7 days"})


class StartOfTab(_Base):
    def setUp(self) -> None:
        super().setUp()
        env = mock.patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        for key in ("WK_CLAUDE_JOB", "WK_ENGINE"):
            os.environ.pop(key, None)  # put back by env.stop

    def now(self, **ago) -> dt.datetime:
        return dt.datetime.now(dt.timezone.utc) - dt.timedelta(**ago)

    def message(self, payload: dict | None = None) -> str:
        code, out, _ = self._run("SessionStart", payload or self._claude("SessionStart", source="startup"))
        self.assertEqual(code, 0)
        try:
            return str(json.loads(out or "{}").get("systemMessage") or "")
        except ValueError:
            return ""

    def test_the_warning(self) -> None:
        self.assertEqual(hook_bus._unchecked_calls_warning(), "")
        start, last = self.now(days=1), self.now(hours=2)
        (self.wk_home / "hook-first-run").write_text(iso(start) + "\n", encoding="utf-8")
        log = write_log(self.wk_home, [unchecked(self.now(hours=30)), unchecked(last), blocked(self.now(hours=1))])
        end, stamp = (start + dt.timedelta(days=7)).strftime("%Y-%m-%d"), last.strftime("%Y-%m-%d %H:%M UTC")
        self.assertEqual(hook_bus._unchecked_calls_warning(),
                         f"Watchkeeper warning: the safety check itself failed and 1 call went through unchecked in the last 24 hours (the last on {stamp}). "
                         f"Until {end}, its first week on this Mac, a check that fails is only logged. Details: {log}. To see the state: /wk doctor.")
        write_log(self.wk_home, [unchecked(self.now(hours=3)), unchecked(last)])
        self.assertIn("and 2 calls went through unchecked in the last 24 hours", hook_bus._unchecked_calls_warning())
        # the week has just ended: the calls of its last day are still shown, with the rule that holds now
        (self.wk_home / "hook-first-run").write_text(iso(self.now(days=7, hours=1)) + "\n", encoding="utf-8")
        self.assertIn(f"(the last on {stamp}). A check that fails blocks from now on. Details: {log}.", hook_bus._unchecked_calls_warning())
        # older than a day, or only blocked: nothing to warn about
        write_log(self.wk_home, [unchecked(self.now(hours=25)), blocked(self.now(hours=1))])
        self.assertEqual(hook_bus._unchecked_calls_warning(), "")

    def test_the_start_of_a_tab_shows_it_to_the_owner(self) -> None:
        self.assertNotIn("Watchkeeper warning", self.message())
        (self.wk_home / "hook-first-run").write_text(iso(self.now(days=1)) + "\n", encoding="utf-8")
        write_log(self.wk_home, [unchecked(self.now(hours=2))])
        text = self.message()
        self.assertIn("Watchkeeper warning: the safety check itself failed and 1 call went through unchecked in the last 24 hours", text)
        self.assertIn("To see the state: /wk doctor.", text)
        self.assertIn("Watchkeeper warning", self.message(), "every new tab shows it while the call is less than a day old")

    def test_not_inside_a_job_and_not_in_antigravity(self) -> None:
        (self.wk_home / "hook-first-run").write_text(iso(self.now(days=1)) + "\n", encoding="utf-8")
        write_log(self.wk_home, [unchecked(self.now(hours=2))])
        for mark in ("WK_CLAUDE_JOB", "WK_ENGINE"):
            with mock.patch.dict(os.environ, {mark: "1"}):
                self.assertNotIn("Watchkeeper warning", self.message(), mark)
        code, out, _ = self._run("SessionStart", self._antigravity())
        self.assertNotIn("Watchkeeper warning", out or "")


if __name__ == "__main__":
    unittest.main()
