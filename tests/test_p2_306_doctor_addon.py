"""P2-306: the doctor counts the hooks-only add-on (mods/watchkeeper-hooks) named in env.CLAUDE_CODE_PLUGIN_DIRS as the safety
check ON in tabs, and the overview shows the release version, not the core's interface number."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from core import wk_cli  # noqa: E402


class DoctorAddon(unittest.TestCase):
    def _home(self, settings):
        d = Path(tempfile.mkdtemp())
        (d / ".claude").mkdir()
        (d / ".claude" / "settings.json").write_text(json.dumps(settings), encoding="utf-8")
        return d

    def tabs(self, settings):
        return wk_cli.safety_check_lines(home=self._home(settings), root=ROOT)[0]

    def test_addon_named_is_on(self):
        line = self.tabs({"env": {"CLAUDE_CODE_PLUGIN_DIRS": os.pathsep.join(["/x/other", str(ROOT / "mods" / "watchkeeper-hooks")])}})
        self.assertEqual(line["status"], "on")
        self.assertIn("mods/watchkeeper-hooks", line["detail"])

    def test_other_folder_is_off(self):
        self.assertEqual(self.tabs({"env": {"CLAUDE_CODE_PLUGIN_DIRS": "/x/other"}})["status"], "off")

    def test_plugin_entry_still_counts(self):
        line = self.tabs({"enabledPlugins": {"watchkeeper@nexodyne": True}})
        self.assertEqual(line["status"], "on")
        self.assertIn("watchkeeper@nexodyne", line["detail"])

    def test_release_version_label(self):
        want = json.loads((ROOT / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))["version"]
        self.assertEqual(wk_cli._release_version(ROOT), want)
        self.assertNotEqual(want, "2.0.0")


if __name__ == "__main__":
    unittest.main()
