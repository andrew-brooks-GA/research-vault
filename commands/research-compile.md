---
description: Regenerate the human-readable vault index into _index/.
argument-hint: "[--vault path] [--stdout]"
---
Run `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" compile` with the user's options, including `--vault` and `--stdout` if supplied. When `--stdout` produces the index, present it and note that the run wrote no `_index/` files. When the command regenerates the `_index/` files, report its summary line.
