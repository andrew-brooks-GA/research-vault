---
description: Validate the research vault and rebuild its derived manifest, then offer safe fixes.
---
Run `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" lint --json`. On exit 0 or 1, say the derived manifest (`.vault-manifest.json`) was rewritten if the JSON has no `PARSE` or `FIELD_SHAPE` violations. If either violation is present, say that lint skipped the rewrite. On exit 2, say lint left the manifest unchanged, even if JSON was printed, and relay stderr.

Summarize violations grouped by code. If any are encoding/formatting/manifest issues, offer to run `lint --fix`; if `WARN_TOPIC_ALIAS` is among the warnings, offer `lint --fix --topics`. Report `WARN_SECRET` separately and ask the user to remove the secret before committing or sharing. Report `WARN_ENTRY_LINK_SKIPPED` separately from fixable entries. Lint skips linked type folders and entry files whose targets are outside the vault or cannot be resolved.
