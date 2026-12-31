# Using research-vault with Codex
<!-- evidence: 2026-11-13-codex-adapter-implementation 2026-11-13-codex-adapter-validation -->

The Codex integration installs project-local skills, reviewer definitions, a pinned CLI/package copy, and optional hooks. The Codex installer does not rewrite the source Claude plugin files. Both hosts use the same vault data and the existing claims ledger.

## Install in a project
<!-- evidence: 2026-11-13-codex-adapter-implementation 2026-11-13-codex-adapter-validation -->

Installing through npm is not supported: Node does not run TypeScript files under a `node_modules` folder. Install it as a Claude Code plugin or from a git clone.

From a research-vault checkout, run:

```sh
node bin/research-vault.mjs host install codex --at /absolute/path/to/your/project
```

Use Node 24.12.0 or newer. Create the destination project first. The installer defines a `launcher` result field containing the absolute launcher path. In your project, use that launcher to create and bind a vault:

```sh
node .research-vault-host/codex/run.mjs init --vault research
node .research-vault-host/codex/run.mjs init --project --vault research --topics kubernetes --globs 'docs/**/*.md'
```

Set `--topics` to the project's default topics and `--globs` to the files that `check` should read when called without a file. Both flags accept comma-separated lists.

You can instead bind an existing vault. A binding naming a vault outside its folder must be acknowledged with `node <plugin>/bin/research-vault.mjs trust` (`init --project` acknowledges the binding it writes, and [Running the CLI](REFERENCE.md#running-the-cli) defines `<plugin>`), or name a vault matching your `RESEARCH_VAULT_PATH`, config pointer or OS default under the [binding rule](../SECURITY.md#repository-bindings). Installation does not choose or change a vault, edit project AGENTS.md, alter global Codex settings, or change Claude configuration. Read the resolved vault's AGENTS.md before writing entries; `host paths` prints the resolved vault directory.

Start Codex in the project, trust the project configuration when appropriate, and review the installed hooks in `/hooks` before trusting them. Restart/discover skills after installation if they are not visible. The recorded live fixture used explicit project trust and hook trust; file installation alone is not evidence of successful host activation.

The installer owns these paths:

- `.research-vault-host/codex/`: a copied package and hash-checking launcher. The package has `SECURITY.md`, to which the installed skills link.
- `.research-vault-host/codex-install.json`: ownership and content hashes.
- `.agents/skills/`: the nine research skills and seven explicit task aliases, with teaching resources.
- `.codex/agents/`: claims-reviewer and short-reader definitions under research-vault-prefixed names.
- `.codex/hooks.json`: generated hook registration, unless `--without-hooks` is specified.

The installer checks ownership before replacing destination files; tests cover existing hooks, symlink and staging collisions. If you already have a hooks file, use `--without-hooks`; retain your settings and either use the explicit checks below or review and merge the adapter commands yourself. If you merge registrations manually, remove those registrations before uninstalling; they are not installer-owned. Do not register the same hook through two installations. Use one project installation rather than combining this route with another copy of the same Codex skills/plugin.

## Task equivalents
<!-- evidence: 2026-11-13-codex-adapter-implementation 2026-11-13-codex-adapter-validation -->

Use `$research` for the orchestration entry point. The other explicit aliases are `$research-init`, `$research-search`, `$research-related`, `$research-lint`, `$research-compile`, and `$research-obsidian`. They are generated from the Claude command bodies and marked explicit-only in their Codex policy metadata.

The nine full workflow skills retain their research names. Codex-generated instructions resolve CLI and asset paths to the installation and use the host's question dialog or conversational questions. The Codex research skill and alias use the sequential unprotected flow. They call for the [unprotected web research warning](../SECURITY.md#research-and-web-pages) before any web request and again in the final answer, and ask once for consent when a user is present. The pinned package omits the Desk server. Its copy of `.claude-plugin/plugin.json` still names that server, and the installer writes no Codex registration for it. The installer creates no Codex agent for any of the four protected run roles. The teaching skill includes the short lesson format, its examples and assets. The start line in “Open and hand over” uses the installed launcher. The learner interview remains in the parent conversation.

Use the installed [research-vault-short-reader agent](../agents/short-reader.md) with the prompt from `teach reader <page>`. The short reader has no `host review` role. If the current session cannot start the agent, ask the user to start it with that prompt in a new Codex session. Record the last line of the agent's reply. The author never gives the verdict.

For existing short courses, follow the [upgrade steps](REFERENCE.md#upgrading-short-courses-to-show-definitions).

There is no automatic interception guarantee for hosted web search. Search the vault explicitly before web research. The generated instructions and session hook repeat this requirement.

The CLI commands `export` and `embed` omit entries labelled private and entries that depend on them. `teach export` refuses when a copied page or `GLOSSARY.md` cites one by ID or address, including in code. The `--include-private` flag allows these entries. See [Private entries](REFERENCE.md#private-entries).

An exported short course carries the generated course page’s definitions in its copy of `short.js`, so the definition buttons work when the copy is opened from disk. See [teach export](REFERENCE.md#teach-export).

For a source marked `captured_via: mcp:<name>`, read the item again through that server and record the result with `verify --id <id> --method <method> --result <result> --by-id <agent>`. You can check quotes against the stored message with `verify --quotes`.

## Vault MCP server

The Claude plugin manifest registers Vault alongside Desk. `host install codex` omits both server executables from the pinned package and writes no MCP registration. For a Codex project, add Vault to the trusted project's `.codex/config.toml` using the absolute path to a research-vault checkout.

```toml
[mcp_servers.vault]
command = "node"
args = ["/absolute/path/to/research-vault/mcp/vault.mjs", "v1"]
```

Start Codex from the project to use its vault binding. To select an explicit vault, append `"--vault", "/absolute/path/to/vault"` to `args`. To use the same operations in a script, run `api v1` through the installed project launcher. The operation inputs and examples are in the [versioned vault interface reference](REFERENCE.md#versioned-vault-interface).

## Claims review
<!-- evidence: 2026-11-13-codex-adapter-implementation 2026-11-13-codex-adapter-validation -->

The review command starts `codex` from `PATH`, so the Codex CLI must be installed and authenticated (for example by signing in). The generated workflows use a new Codex CLI session for every claims review.

```sh
node .research-vault-host/codex/run.mjs host review codex --role claims-reviewer --draft /absolute/path/to/draft.md --out /tmp/claims-review-1.json
```

The runner gives the Codex process three minutes by default. Use `--timeout 30` to allow 30 minutes. A timeout exits 2, leaves no report and gives the retry option on stderr. See the [host command](REFERENCE.md#host) for the allowed range.

On exit 0 or 1, the command writes the JSON report to `--out`, prints the reviewer's response on stdout, and prints `Codex review report: <out>; ledger unchanged` on stderr. It also says how many units the verdict covers, for example `Codex verdict PASS for the 2 units asked. gate record decides about the draft.` For a part, the line names the part. A `PASS` there says nothing about units that wait for a decision, scripts to acknowledge or versions to verify, and a final round is never recorded as a `PASS`.

- **0** for `PASS`.
- **1** for `FAIL-as-sent` or `INCOMPLETE`.
- **2** for a review refusal, review failure or flag error. A thrown review error prints an `error:` line on stderr. See [Commands](REFERENCE.md#commands) for flag diagnostics. Ignore any file at `--out` after exit 2. The only accepted value for `--role` is `claims-reviewer`.

The reviewer may search every vault entry. A change during review to an entry, a listed image or a named repository file discards the result. The error identifies the change as `listed evidence`, `image`, `other entry` or `repository file`. If only other entries changed, review again when no other session writes to the vault.

For evidence not cited in the draft, add `--extra <comma-separated-entry-ids>`. The runner checks citations and constructs the changed-unit evidence list. It refuses stale/superseded or uncovered extra evidence. Choose a new `--out` path in an existing folder. The path with `.unusable.txt` appended must also be new.

The default configured model is `gpt-6.1-sol` with `high` effort; use `--model` and `--effort` explicitly to choose another available configuration. The install-time options set the generated native agent definitions and generated review commands. Direct review-time options set the fresh CLI process; a manually entered review command without those options uses the CLI defaults. A process error is an error, not a fallback to another model or an author-written verdict.

The runner passes flags requesting disabled project instruction loading, hooks, plugins, apps, memories and web search for its new read-only CLI session. The CLI and native Codex claims reviewers both get instructions for one JSON object without a code fence, verdict line or other text. The runner requires a completed process and checks the structured reply and the draft and evidence snapshots. Its JSON report names the mechanism, configured model/effort, policy and input hashes, verdict and response. Actual model identity is recorded as unknown because this runner does not establish it from runtime events.

The read-only sandbox is not a file-read or tool allowlist. Evidence-only access remains a reviewer instruction; this is not the same enforcement as Claude's declared Read/Grep/Glob list. Treat generated native Codex agents as operating within the host permission configuration; the generated definitions do not establish a separate file allowlist. Stronger isolated review bundles and strict ledger provenance are separate hardening work, not guarantees of this integration.

The installed `$research-claims-gate` skill follows `gate next <draft>` through whole reviews and reviews in parts, and through the recording. It uses the checked launcher and the model and effort chosen at installation. Pass `--final` to the host review when `gate next` calls for a final round. The claims report gives `reviewHash` and `outcome`. To record the reply, run `gate record <draft> --reply <report.json> --expect <reviewHash>` with the same `--extra` ids. The recorder takes the requested settings, the host and the mechanism from the report, and refuses a `--requested` or `--host` that differs from it. These are declared, not proved. A model and effort that neither gives are recorded as `unknown`, and a host that neither gives is left out.

When `gate next` prints `--parts`, write the folder with that command and review each part with `host review codex --draft <draft> --part <n> --replies <folder>` and the same `--vault`, `--extra` and `--final`. The command saves the reply as `part-<n>-reply.md` and writes no report. It does not save a reply that is too large or names another round. It refuses a folder of an earlier round and an existing reply. Record the folder with `gate record <draft> --replies <folder> --requested <model>/<effort> --host codex/fresh-cli-read-only`, since it holds no report. After an unusable reply, rename that file and review the part again; the other replies stay.

For a draft with an `evidence-file:` declaration, use `host review codex`. A whole review creates a temporary `review-copy` holding the vault entries and the named repository files as entries. The temporary review folder is removed when the CLI finishes. For a whole review of such a draft, a detached cleanup process removes it if a signal stops the CLI. A part reads the `review-copy` in its `--replies` folder and refuses a folder without one. A refused file or ID gives `error: <message>`, exit 2 and no report. A repository file changed during review gives `error: evidence changed during review; result not recorded: repository file <path> (changed)`. Without a binding for a repository draft the command gives `error: review draft must be in a bound project or vault` and exits 2.

`gate record --reply` takes a Codex claims report up to 16 MiB. A raw reply can be up to 262,144 bytes. The same limit applies to the report's `response` measured in UTF-8 bytes.

The claims reviewer uses `unread` to list the draft, listed entries or listed images it tried to open and could not. When `unread` names files, with no blank name, and the round is the current one, the runner exits 2 and writes neither a report nor a saved reply. Check that the Codex CLI can read the files. For drafts without repository evidence, the native reviewer below is also available.

After a completed review with unchanged inputs, the runner saves a nonblank unusable claims reply verbatim to `<out>.unusable.txt` and exits 2. If it prints a `gate record` command, run it with the installed launcher in place of `research-vault`. Then run `gate next`. See [Unusable claims replies](REFERENCE.md#binding-a-repo-to-a-vault) for the conditions and how to record a corrected copy.

Use the native agent **research-vault-claims-reviewer** only for drafts without repository evidence. If the Codex CLI is missing or cannot read those files, start a fresh Codex session with that agent. Give it the absolute draft and vault paths and this evidence instruction.

```text
Draft: <absolute draft path>
Vault: <absolute vault path>
Evidence (claims may rest ONLY on these vault entries):
Open another entry only if the permitted search finds it or an `open finding` line names it, and only to check for a contradiction.
```

Paste the output of `gate evidence <draft> --changed --bare` below those lines. Leave out the review hash line and stderr diagnostics. Use the same `--extra` ids and add `--final` for a final round. Save the reviewer's last message unchanged. Record it with `gate record <draft> --reply <file> --expect <hash> --requested <model>/<effort> --host codex/native-agent`, using the hash from `gate evidence` and the same `--extra` ids. Then run `gate next`.

## Hooks and explicit checks
<!-- evidence: 2026-11-13-codex-adapter-implementation 2026-11-13-codex-adapter-validation -->

The Codex adapter defines handler mappings for SessionStart, PreToolUse, PostToolUse and Stop. When Stop blocks for a draft without a verdict, its message has the command `node '<launcher>' gate next '<absolute path>'`, unless the path cannot be printed as it is. It translates apply_patch headers into a deduplicated set of created, updated, moved and deleted paths. The adapter error branch defines a warning system message; run the explicit checks instead of treating a skipped hook as success. Shell commands that edit files are not parsed as patches. Each edited file contributes up to 40 rows of post-edit context, with a 65,536-byte limit on those rows as JSON strings. The adapter combines the resulting contexts for a multi-file edit. When the binding has a valid `references.hosts` list, the adapter also relays advice about pages on those hosts that a non-source vault entry links to without a recorded source.

SessionStart passes along a refused-binding notice. It adds guidance to search the vault and read its AGENTS.md only when discovery finds a vault with content.

When hooks are unavailable or disabled, use the pinned launcher for search before web research, `lint --fix` after vault edits, `check --check <file>` for citations, `gate status <file> --check` before completing a gated draft, and `gate staged --check` before committing. For the vault summary and any claims reviewer notice, run the installed `hooks/codex.mjs SessionStart` with a JSON event containing the current working directory. Contributors can run `node scripts/deps.mjs <edited-path>` in the source checkout for dependency advice; the adapter also offers a Dependencies event for an explicitly registered development hook.

## Upgrade and uninstall
<!-- evidence: 2026-11-13-codex-adapter-implementation 2026-11-13-codex-adapter-validation -->

Run the install command again from the desired research-vault checkout to update the pinned copy. The teaching package ships `short.css` and `short.js`. See [Leaving the long lesson format](REFERENCE.md#leaving-the-long-lesson-format) to update a workspace. For a teaching workspace, automatic claims checks cover numbered pages in `short/`. Use `gates.globs` to include reference documents, old drafts or `README.md`. Inspect first with `--dry-run`. The launcher checks copied package hashes; the tests demonstrate rejection of a modified package file. Project relocation requires reinstalling because generated instructions contain absolute paths.

The installed `PROBE-EVIDENCE.md` shows how to store fetched text with `--content-file` and how to cite committed code. After reinstalling, the pinned `teach lint` and `teach status` report changed or unchecked lesson code citations. See [teach lint](REFERENCE.md#teach-lint).

```sh
node bin/research-vault.mjs host status codex --at /absolute/path/to/your/project
node bin/research-vault.mjs host install codex --at /absolute/path/to/your/project --dry-run
node bin/research-vault.mjs host uninstall codex --at /absolute/path/to/your/project
```

Status lists changed or missing owned files. Upgrade and uninstall refuse those conflicts: back up your edits and restore the owned files before retrying. Uninstall removes only unchanged manifest-owned files; it leaves vaults, bindings, personal files and unrelated configuration alone. Empty directories may remain. Do not remove the installation manifest while managed files are still installed.

## Validation scope
<!-- evidence: 2026-11-13-codex-adapter-implementation 2026-11-13-codex-adapter-validation -->

Live fixtures on macOS with Codex CLI 0.169.0 returned `PASS` for supported claims and `FAIL-as-sent` for unsupported claims. The recorded SessionStart, PostToolUse and Stop events included a blocking Stop followed by its recursion guard.

On 2026-12-30 three authenticated claims reviews ran on Linux, while this version was being built, with Codex CLI 0.180.0 and the settings `gpt-6.2-sol` and `high`. They recorded `FAIL-as-sent`, `PASS` after a correction, and `PASS` against a vault of about 3,600 entries, with a report of 599,854 bytes. The live checks of this version did not cover macOS or another Codex version.

The automated tests cover installation ownership, quoting, nested-directory execution, pinned-package drift, rollback on a staging collision, event normalization, traversal rejection and review failure handling. Live Codex acceptance results are recorded separately from those tests. The current integration does not claim desktop/hosted support, enforced evidence-only filesystem access, or a strict replacement for legacy gate provenance.
