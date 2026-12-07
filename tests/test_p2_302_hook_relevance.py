"""P2-302: no `metadata` map in Antigravity output; learning items only when relevant."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import hook_bus  # noqa: E402
from core.learning_engine import learning_item_is_relevant  # noqa: E402

SPENDING = "my gemini limits are spending too quickly, how many tokens does Watchkeeper use per prompt?"
RUST_SNIP = dict(
    language="rust",
    tags=["rust", "filesystem", "rename"],
    title="Guard EXDEV rename in trash.rs",
    summary="Fallback to copy and delete when rename crosses devices",
)


class AntigravityShapeTests(unittest.TestCase):
    def test_hook_bus_inject_has_no_metadata(self) -> None:
        out = json.loads(hook_bus._ag_inject("text", "badge"))
        self.assertNotIn("metadata", out["injectSteps"][0]["systemMessage"])
        self.assertEqual(out["injectSteps"][0]["systemMessage"]["systemMessage"], "text")

    def test_sources_never_build_metadata_in_inject_steps(self) -> None:
        for rel in (
            "reprompt/scripts/reprompt_inline_hook.py",
            "reprompt/scripts/reprompt_skill_hook.py",
            "bin/wk-graph-hook.py",
            "core/hook_bus.py",
        ):
            src = (ROOT / rel).read_text(encoding="utf-8")
            self.assertNotIn('"metadata"', src, rel)
            self.assertNotIn('"user_markdown"', src, rel)


class LearningRelevanceTests(unittest.TestCase):
    def test_rust_snippet_dropped_on_token_spending_prompt(self) -> None:
        self.assertFalse(learning_item_is_relevant(SPENDING, **RUST_SNIP))

    # P2-302 review: the language alone is not enough; it lowers the bar from two shared words to one.
    def test_language_word_needs_one_shared_word(self) -> None:
        self.assertFalse(learning_item_is_relevant("fix the rust build please", **RUST_SNIP))
        self.assertTrue(learning_item_is_relevant("fix the rust rename please", **RUST_SNIP))

    def test_file_extension_needs_one_shared_word(self) -> None:
        self.assertFalse(learning_item_is_relevant("look at src/main.rs", **RUST_SNIP))
        self.assertTrue(learning_item_is_relevant("the rename in src/main.rs fails", **RUST_SNIP))

    def test_the_language_name_is_not_a_shared_word(self) -> None:
        self.assertFalse(learning_item_is_relevant("rust please", **RUST_SNIP))

    def test_file_name_keeps_it(self) -> None:
        snip = dict(RUST_SNIP, language="text", tags=[])
        self.assertTrue(learning_item_is_relevant("why does trash.rs fail", **snip))
        self.assertTrue(learning_item_is_relevant("see trash.rs", **dict(snip, title="x", file_hints=["src/util/trash.rs"])))

    def test_keyword_overlap_needs_two_words(self) -> None:
        snip = dict(language="", tags=["rename", "filesystem"], title="Cross device move", summary="")
        self.assertFalse(learning_item_is_relevant("rename the heading", **snip))
        self.assertTrue(learning_item_is_relevant("rename a file across a filesystem", **snip))

    def test_generic_words_do_not_count(self) -> None:
        snip = dict(language="", tags=["code", "file", "test"], title="verified code snippet", summary="test file error")
        self.assertFalse(learning_item_is_relevant("this code file test error is verified", **snip))


if __name__ == "__main__":
    unittest.main()
