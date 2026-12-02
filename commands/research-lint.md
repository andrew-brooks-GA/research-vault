---
description: Validate the research vault and rebuild its derived manifest, then offer safe fixes.
---
Run `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" lint --json`. Tell the user whether this run rewrote the derived manifest (`.vault-manifest.json`), which it does when it returns JSON without `PARSE` or `FIELD_SHAPE` violations. Summarize violations grouped by code. If any are encoding/formatting/manifest issues, offer to run `lint --fix`; if `WARN_TOPIC_ALIAS` is among the warnings, offer `lint --fix --topics`. Report `WARN_ENTRY_LINK_SKIPPED` separately from fixable entries. Lint skips linked type folders and entry files whose targets are outside the vault or cannot be resolved.
