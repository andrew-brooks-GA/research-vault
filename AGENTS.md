# Contributing to research-vault

This repo is the research-vault plugin: a Node CLI with no runtime dependencies (`bin/`, `engines` >=24.12.0), Claude Code hooks (`hooks/`), skills (`skills/`), agents (`agents/`) and the vault template (`vault-template/`). The file you are reading is for working on the plugin; the instructions for a vault itself are written into each vault's `AGENTS.md` by `generateAgentsMd` at `init`.

## Before you commit

`npm run check` runs the seven fast checks below at once and then `npm test`. It is the list below in one command.

- `npm test` (isolated environment; a test or a test file may run 10 minutes and the whole run 20): every test passes.
- `npm run typecheck`: the TypeScript sources type-check (`tsc` over `tsconfig.json`, which emits nothing). It needs the development tools: run `npm ci --ignore-scripts` in `tooling/` once, and again when `tooling/package-lock.json` changes. Of the tests, those of the comparison tool (`test/d6-compare.test.mjs`), the launcher source scans (`test/launcher.test.mjs`) and the linter's rules (`test/tooling.test.mjs`) need them, and they fail without them.
- `npm run lint`: the linter (Oxlint, configured in `tooling/.oxlintrc.json`) reports nothing for the TypeScript sources: no `any`, no non-null assertion, no type assertion, no number without a name other than -1, 0 and 1, no identifier outside camelCase, PascalCase and UPPER_CASE, no one-letter name other than `i`, `j` and `_`, and no comment that switches a check off. It needs the same development tools as the type check. The `declare` keyword is forbidden in them too: `test/no-declare.test.mjs` fails on one.
- `npm run lint:self`: the vault template lints clean.
- `node scripts/check-agentsmd-drift.mjs`: the generated vault AGENTS.md matches `schema/AGENTS.golden.md`.
- `node scripts/generated-blocks.mjs`: checks generated blocks against their definitions. Regenerate them with `node scripts/generated-blocks.mjs --write`.
- `node scripts/check-encoding.mjs`: no BOM, CR byte or double-encoded mojibake sequence in any tracked file that is not binary.
- `node bin/research-vault.mjs gate staged --check`: gates files covered by the nearest `.research-vault.json` binding (see `docs/REFERENCE.md`, Gate); staged gated files need a `PASS` or `MERIT` claims verdict for their staged content from `research-claims-gate`. The binding is git-ignored, so a fresh clone has none: without one, the command gates nothing and passes. CI does not run this check. `git config core.hooksPath .githooks` enables it before commits. See [binding setup](docs/ADOPTING.md#1-put-a-vault-inside-the-repo).

## Before a release

- The version is raised in `package.json` and `.claude-plugin/plugin.json` together, with a dated section in `CHANGELOG.md`, in every push to `master` that changes a shipped file: an installed plugin updates only when the version changes.
- A reviewer who did not write it reviews the diff since the last release tag for security, and the review is recorded with the release.
- Whoever holds the design files under `docs/specs/` runs `node bin/research-vault.mjs check --check` on the design and verifies again each entry it reports as stale.
- A tool update is one commit that changes `tooling/package.json` and `tooling/package-lock.json`, with the source changes the newer tool asks for; its message names the release notes read.
- When the Node floor moves, update `engines.node` in `package.json` (which `bin/lib/node-floor.mjs` reads), both versions in the `floor-smoke` job in `.github/workflows/ci.yml` and the lines that state the floor in `README.md`, `AGENTS.md`, `docs/CODEX.md` and `docs/REFERENCE.md` together. Read the new Node's documentation again for what it does with TypeScript files.
- The compile cache folder (see `SECURITY.md`) can hold entries of old versions. It is safe to delete.

## New tests

- A test names one behaviour and is shown failing without it before it is kept: the commit message or the pull request records the run against the code without the change (or with the one check removed). `node scripts/fail-first.mjs <test file>... [--name <pattern>] [--base <revision>]` copies the named test files into a temporary worktree of the base revision (`HEAD` by default), runs them there and in the working tree, and prints both results as the record; it exits 0 only when the base run fails and the working tree's passes, and 2 when a run cannot be judged. It compares two trees: that the base fails for want of the change, and not for another reason, is still the author's to see.
- A test of a refusal asserts what did not happen (no file changed by name or bytes, no process started, nothing sent), not only the message or status.
- A test of a path check builds the real layout (a link, a folder that is a link, a file that is a link) and compares the outside location before and after.
- A test does not compute its expected value with the function under test or a helper the code under test calls.
- A test does not read a code file as text, except a named source-scan guard whose comment says what it guards.
- A test that starts a process or a server has a time limit and compares only the output it is about.
- No test count is reported as evidence. A report says what would be caught.
- One new test per behaviour; a batch of tests for one change is split by the behaviours it claims.
- A new code file needs a test that loads it: CI coverage fails for files loaded by no test and when a total falls below its floor in `scripts/coverage.mjs`.

## Rules

- `schema/AGENTS.golden.md` is generated from `schema/` by `bin/lib/agentsmd.ts`. Never edit it by hand; change the schema or the generator and regenerate it (the drift script's failure message carries the regenerate command).
- Every change gets a line under `## [Unreleased]` in `CHANGELOG.md`.
- ESM only (`.mjs`, and `.ts` for a converted source, which Node runs as it is: nothing is built), no runtime dependencies, no classes. Development tools (the TypeScript compiler, Node's type declarations, the linter and the parser the conversion check uses) live in `tooling/`, pinned to exact versions by `tooling/package-lock.json` and installed by running `npm ci --ignore-scripts` in `tooling/`. Shipped code never imports them, and the repository root keeps no dependency and no lockfile. Keep a change small and in the style of the code around it.
- Before renaming or removing a file, a CLI flag, a skill, an agent or an npm script, run `node scripts/deps.mjs <path>` (or `cli:<command>`, `npm:<script>`) and update every dependent it lists; `npm test` fails on a reference to something that no longer exists. When a change makes two files depend on each other through anything other than a path (a copied value, a printed string, a name, a format), add a `COUPLINGS` row in `scripts/deps.mjs`.
