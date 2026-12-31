# Adopting research-vault in a code project

The steps, in order, to make a repo cite its research from code, fail CI when a citation goes stale, and draw the result. Run CLI examples from the repo root. For examples shown without a launcher, prepend `node <plugin>/bin/research-vault.mjs` as described in [Running the CLI](REFERENCE.md#running-the-cli). In Claude Code, install the plugin per the README and use the available wrappers (`/research-vault:research-init`, `/research-vault:research-search`, `/research-vault:research-related`, `/research-vault:research-lint`, `/research-vault:research-compile`, `/research-vault:research-obsidian` and `/research-vault:research`). The guide's other commands, including `check`, `capture` and `gate`, have no wrapper and use the `node` launcher, which the agent uses for those three commands when following `research-authoring` and `research-claims-gate` in Claude Code.

Installing through npm is not supported: Node does not run TypeScript files under a `node_modules` folder. Install it as a Claude Code plugin or from a git clone.

## 1. Put a vault inside the repo

```text
node <plugin>/bin/research-vault.mjs init --vault research
node <plugin>/bin/research-vault.mjs init --project --vault research --code-links 'src/**/*.ts,src/**/*.js'
```

The first command scaffolds `research/` (entry folders, `taxonomy.json`, a generated `AGENTS.md`, a `.gitignore` for the derived caches). The second writes `.research-vault.json` at the repo root, binding the repo to that vault and naming which files are code. Commit both. Code links need the vault inside the repo; a shared vault elsewhere can be cited from prose when its binding is approved with `node <plugin>/bin/research-vault.mjs trust` (as `init --project` does), without needing the variable, or when it matches your `RESEARCH_VAULT_PATH`, config pointer or OS default under the [binding rule](../SECURITY.md#repository-bindings).

The plugin ships comment and declaration patterns for Lua, the JavaScript and TypeScript family, Python, Go, Rust, Zig, Ruby, shell and C/C++. Another language, or a stricter rule, is two regexes under `code.languages` in that file; see the Reference, "Code links".

## 2. Say where the dependency version lives

In the binding's `code` object, add an entry under `versions` for each dependency your code is checked against. Its `file` must be a non-empty path relative to the repository, with no drive specifier or `..` segment, and resolve inside it with links followed. The pattern's first capture group, matched against the whole file, is the declared version:

```json
"code": {
  "globs": ["src/**/*.ts", "src/**/*.js"],
  "languages": {},
  "versions": {
    "sdk": { "file": "package-lock.json", "pattern": "\"node_modules/sdk\": \\{\\s*\"version\": \"([^\"]+)\"" }
  }
}
```

For other version-file formats, supply a pattern that captures the declared version; the lockfile pattern above is an example configuration. Skip this step if nothing in the code depends on a versioned API.

## 3. Capture the research, then cite it above the code

Capture a source, note or snippet the usual way (`capture`, or in Claude Code "capture this page"). Then put its id on a comment line of its own directly above the column-0 declaration that rests on it, with a pin when the call is to a versioned dependency:

```ts
// Retry budget and backoff per 2026-03-03-sdk-retry-semantics@sdk=0.20
export async function withRetry(fn) {
```

Only blank and comment lines may sit between the comment and the declaration. One link per declaration the entry justifies; an indented method is not seen, so cite the enclosing column-0 declaration.

## 4. Check it

```text
node <plugin>/bin/research-vault.mjs check            # prints every link that is not ok
node <plugin>/bin/research-vault.mjs check --check    # exits 1 on stale, uncovered or unattached, or a glob that matches no file
node <plugin>/bin/research-vault.mjs check --json     # the rows, for tools
```

`uncovered` means the id names no entry; `unattached` means the comment reached no declaration. `stale` can indicate a superseded entry, missing version-configuration key, pinned-version mismatch, or failed freshness check. Pinned links use the version rule instead of the time rule, except volatile entries remain stale; unpinned links use freshness checks.

## 5. Fail CI on it

Add this job to a GitHub Actions workflow file.

```yaml
jobs:
  research-vault:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 26 }
      - run: git clone --depth 1 --branch v0.31.0 https://github.com/andrew-brooks-GA/research-vault.git /tmp/research-vault
      - run: node /tmp/research-vault/bin/research-vault.mjs lint --vault research
      - run: node /tmp/research-vault/bin/research-vault.mjs lint --vault research --check
      - run: node /tmp/research-vault/bin/research-vault.mjs check --check
```

Under `--check` every glob in the binding (and every positional glob) must match at least one file, so a binding that names a language or a folder the project does not have yet fails CI until it does; drop that glob or add the file.

The implementation defines a manifest write in the non-check `lint` path and a comparison in the `--check` path.

## 6. Gate the claims, when you want review

A linked symbol can be gated like a document. Start with `gate next <file>`. When a review is due, the printed `gate evidence` command lists the changed symbols and their evidence, a fresh `claims-reviewer` agent judges whether the code follows the entries it cites, and `gate record <file> --reply <reply> --expect <review hash>` derives and stores the verdict keyed to that symbol's text. A later edit to the function body can reopen just that symbol. The `research-claims-gate` skill specifies this loop for Claude Code.

## 7. Look at it

```text
node <plugin>/bin/research-vault.mjs obsidian --vault research
```

writes `research/_obsidian/`, a derived, git-ignored view: one note per entry, one per linked code file, wikilinks for every edge, and a seeded graph configuration. Open that folder, not `research/`, as an Obsidian vault and use its graph view.

## 8. Feed your own graph

If the project already has a graph of its code, keep it and add the research as leaf nodes. Two outputs carry everything, both plain JSON: `research/.vault-manifest.json` after `lint`, and `check --json`. The keys are the integration contract in the Reference, "Reading the graph from outside", and `examples/graph-dot.mjs` is the join written out:

```text
node /path/to/research-vault/examples/graph-dot.mjs . > graph.dot
dot -Tsvg graph.dot > graph.svg
```

`examples/blast-radius.mjs` is the other direction, for the day a source is superseded: given the manifest, the entry's id and the `check --json` of every repo that cites the vault, it walks `sources` and `contributing_ids` inward and lists the entries that rest on it and every symbol or document citing one of them.

```text
node <plugin>/bin/research-vault.mjs check --json > check.json
node /path/to/research-vault/examples/blast-radius.mjs research/.vault-manifest.json <id> check.json ../other-repo/check.json
```

Rebuild the research outputs whenever the code graph is rebuilt. Keep generated outputs uncommitted and regenerate them after relevant changes.

## Codex entry points
<!-- evidence: 2026-11-13-codex-adapter-implementation 2026-11-13-codex-adapter-validation -->

Codex users can install project-local task skills and use a pinned CLI launcher from their bound repository. Follow [Codex setup](CODEX.md) for installation, review dispatch and explicit checks when hooks are unavailable. The existing vault and binding remain shared with Claude.
