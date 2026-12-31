---
description: Scaffold a research vault at the discovered location and show setup guidance when needed.
disable-model-invocation: true
---
Run `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" init` and relay its output. `init` prints a `RESEARCH_VAULT_PATH` line only when the vault would not be found without it; when printed, tell the user that line.

## Bind a repo to a vault (`--project`)

To bind the current repo to a vault instead of scaffolding one, run `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" init --project`. It writes a `.research-vault.json` at the current directory pointing at the resolved vault; it does not scaffold a vault. A binding can name a vault outside its folder when acknowledged with `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" trust` (`init --project` acknowledges the binding it writes), or when it matches the user's `RESEARCH_VAULT_PATH`, config pointer or OS default under the [binding rule](../SECURITY.md#repository-bindings). Relay the warning if the command writes a binding that discovery would refuse. The `research-authoring` skill applies to citation work in a repo with a `.research-vault.json` binding.

- Optional flags seed the file's capture `defaults` and `references.globs`: `--domain <d>`, `--topics <a,b>`, `--globs <a,b>`, `--volatility <tier>` (volatility defaults to `fast`).
- `--code-links <glob,glob>` adds a `code` block (`globs`, `languages`, `versions`) so vault ids in comments above declarations in those files are checked and gated (see "Code links" in `${CLAUDE_PLUGIN_ROOT}/docs/REFERENCE.md`). It needs a relative `--vault` inside the repo; with an absolute, `..` or absent vault it prints the reason and exits 1. A `versions` key and a `languages` row for a language the plugin does not ship are added to the file by hand. A versions file must be a non-empty path relative to the repo with no drive specifier or `..` segment and resolve inside it.
- It creates `.research-vault.json` exclusively and refuses an existing file or link at that name.

## Other init modes

- `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" init --refresh-docs` regenerates `AGENTS.md` and `taxonomy.json` from the current plugin schema and reports the state of each shipped `meta/` file. The target needs `meta/freshness-policy.md` or both `sources/` and `notes/`, plus `.vault-manifest.json` or a `taxonomy.json` with `artifact_type` and `verification_method`. If it fails this check, the command exits 1 without writing. Use `--vault` to name the vault's folder.
- With `--refresh-docs`, `--meta-add` copies absent templates. `--meta-overwrite <path>[,<path>]` copies the named templates, replacing existing files. Use paths such as `meta/freshness-policy.md`. A template marked `differs` may hold intentional local edits. Replacing `meta/source-blocklist.json` clears the vault's list.
