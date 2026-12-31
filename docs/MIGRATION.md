# Migrating an existing vault

To move your existing research entries into a vault managed by this plugin:

1. Run `node <plugin>/bin/research-vault.mjs init` (`<plugin>` as in [Running the CLI](REFERENCE.md#running-the-cli)) or `/research-vault:research-init` to scaffold an empty vault at the resolved location.
2. Copy your existing `sources/`, `notes/`, etc. entries into the new vault's matching folders.
3. Run `node <plugin>/bin/research-vault.mjs lint --fix` to normalize encoding/formatting and rebuild the manifest, then `node <plugin>/bin/research-vault.mjs lint` to surface any schema violations to fix by hand.
4. Personal/machine-specific paths belong only in your private entries — never commit them to this plugin repo.

## Upgrading an existing vault across plugin versions

The steps above import loose notes into a *new* vault.

Read each applicable upgrade note in [CHANGELOG.md](../CHANGELOG.md) for releases after the plugin version that last wrote the vault, up to and including the installed version.

- **0.17.1** — **Upgrading**
- **0.17.0** — **Upgrading**
- **0.16.0** — **Upgrading**
- **0.15.0** — **Upgrading**
- **0.14.0** — **Upgrading**
- **0.7.0** — **Upgrading an existing vault**
- **0.6.0** — **Upgrading an existing vault**
- **0.3.0** — **Upgrading an existing vault**

If the vault was created under 0.2.x and the upgrade crosses 0.3.0, back up the entries first, then follow the quote-residue sweep in the 0.3.0 note before the first post-upgrade entry write.

For every upgrade, run `node <plugin>/bin/research-vault.mjs init --refresh-docs` to regenerate `AGENTS.md` and `taxonomy.json` from the installed plugin's schema and see which shipped `meta/` files are absent, identical or different. Review differences for local changes. Add missing templates with `--meta-add`, or use `--meta-overwrite <path>[,<path>]` to copy named templates over the vault's files. Replacing `meta/source-blocklist.json` clears the vault's list. Run `node <plugin>/bin/research-vault.mjs lint` to report vault violations. Plain `lint` attempts to rebuild the manifest when there are no entry parse or field shape violations.

Note: `capture` supports all six types (source/note/synthesis/snippet/experiment/question) with their type-specific flags; you can also author entries by hand per the schema, and `lint` enforces required fields either way.

A project whose code comment pattern has several capture groups can get files to review that the gate previously omitted.

## Adding Codex to an existing project
<!-- evidence: 2026-11-13-codex-adapter-implementation 2026-11-13-codex-adapter-validation -->

Use the additive project installer described in [Codex setup](CODEX.md). It preserves the existing Claude scaffolding and does not migrate the claims ledger. Review reports identify the Codex mechanism separately from the existing ledger policy hash. Modified or missing managed files stop upgrade/uninstall; restore them after backing up personal changes before retrying.
