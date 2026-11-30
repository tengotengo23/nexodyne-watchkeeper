---
description: The notes desk: class the open items on NOTES_FOR_MASTER.md and queue the doable ones.
---

Run the notes desk:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/wk.mjs" notes scan --quiet && node "${CLAUDE_PLUGIN_ROOT}/bin/wk.mjs" notes next $ARGUMENTS
```

Then follow the wk-notes skill: `show` one item at a time, `mark` each, do the doable ones first. Never edit the notes page.
