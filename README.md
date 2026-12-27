# 🗃️ research-vault

A research notes folder with provenance and freshness metadata for your coding agent.

![CI](https://github.com/andrew-brooks-GA/research-vault/actions/workflows/ci.yml/badge.svg)
![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Node ≥24.12.0](https://img.shields.io/badge/node-%E2%89%A524.12.0-brightgreen.svg)
![dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)

## The problem

An answer without a source or freshness date leaves you to decide how much to trust it. Keep the evidence alongside your notes so it is available for later checks.

## What this does

research-vault gives the agent a folder of Markdown notes and instructions to search, cite and maintain it.

- **Capture for later use.** Ask the agent to capture a doc page, a paper or a decision. It writes an entry with the right metadata. The entry stays on disk for later sessions; retain and back up your vault.
- **Every entry with a `volatility` has a review interval.** Fundamentals get three years, mature practices one year, tool-specific facts ninety days, and prices or "current best model" claims are always flagged for re-checking. The instructions require the agent, before citing an entry, to compare the last check against the interval and report when it might have aged.
- **Answers come from your notes first.** Each vault carries an instructions file that tells the agent to search it before guessing, and to say how fresh what it found is.
- **Your code can cite it too.** In a repo bound to a vault inside it, a comment above a function names the entry the function was written against, optionally pinned to the dependency version your project declares. When the declared version differs from the pin, `check` reports the link as stale and `check --check` exits 1. After the pin moves to a version that has no record yet, the review gate asks for a record that the cited evidence covers that version.
- **Plain files and a CLI.** A Claude Code plugin and a Node command-line tool. Other agents can use the files and instructions with an appropriate host integration; this is not an arbitrary-host compatibility guarantee.

Plain Markdown. Nothing to install beyond Node and git. Source ingest and embedding have explicit network opt-ins. Embedding requires `RESEARCH_VAULT_ALLOW_NETWORK=1`, `--ack-data-egress` and `RESEARCH_VAULT_EMBED_URL` matching the binding's endpoint.

## What it looks like

The dialogue below is illustrative, not a captured acceptance run. The terminal transcript after it is captured output.

```text
You:    digging into vcluster sleep mode — capture https://docs.vcluster.com/sleep-mode
Claude: Captured · vcluster 0.20 · topics: kubernetes, vcluster, cost-optimization

  …four months later, a brand-new session…

You:    how does vcluster sleep mode work again?
Claude: From your vault (vcluster 0.20 · last verified 4 months ago):
        sleep mode scales idle workloads to zero and wakes them on demand…
        ⚠ fast-moving and past its 90-day window — want me to re-verify against the live docs first?
```

And from code, in a repo whose vault lives inside it. This transcript is the output of one run in a throwaway repo; `research-vault/bin/research-vault.mjs` stands for `<plugin>/bin/research-vault.mjs`:

```text
$ cat src/sleep.lua
-- sleep call order per 2026-11-16-sleep-mode-api@sdk=0.20.4
local function sleep(client)
  client:pause()
  client:scale(0)
end

return sleep
$ node research-vault/bin/research-vault.mjs check   # package-lock.json now declares sdk 0.21.0
STALE     src/sleep.lua:1 sleep  2026-11-16-sleep-mode-api  (sdk 0.20.4 -> 0.21.0)
check: 1 file(s); 0 ok, 1 stale, 0 uncovered, 0 unattached, 1 code link(s)
versions: sdk=0.21.0
```

## Install

Installing through npm is not supported: Node does not run TypeScript files under a `node_modules` folder. Install it as a Claude Code plugin or from a git clone.

You need:

- Node 24.12.0 or newer, and git.
- For the plugin route, Claude Code (tested with 2.1.331).
- Per feature: the `codex` CLI for `host review codex`; for a teach lab or checked task, the interpreter named on its script's `#!` line.

The Claude commands below are an installation recipe; authenticated Claude acceptance has not been run for this update.

In Claude Code:

```text
/plugin marketplace add https://github.com/andrew-brooks-GA/research-vault.git
/plugin install research-vault@research-vault
/reload-plugins
/research-vault:research-init
```

Without Claude Code:

```text
git clone https://github.com/andrew-brooks-GA/research-vault.git
node research-vault/bin/research-vault.mjs init
```

<!-- evidence: 2026-11-13-codex-adapter-implementation 2026-11-13-codex-adapter-validation -->

For Codex, install the project-local integration with `node research-vault/bin/research-vault.mjs host install codex --at /absolute/path/to/project`. See [Codex setup, review workflows, hooks, and uninstall](docs/CODEX.md). This keeps the existing Claude plugin configuration intact.

In a repo you work in, `node <plugin>/bin/research-vault.mjs init --project` writes a `.research-vault.json` that points commands run inside the repo at a vault. `--vault` takes precedence. A vault outside the binding's folder is accepted when its binding is approved with `node <plugin>/bin/research-vault.mjs trust` (as `init --project` does), without needing the variable, or when it matches your `RESEARCH_VAULT_PATH`, config pointer or OS default under the [binding rule](SECURITY.md#repository-bindings). To keep the vault inside the repo and let its code cite entries, run `node <plugin>/bin/research-vault.mjs init --vault research` first, then `node <plugin>/bin/research-vault.mjs init --project --vault research --code-links 'src/**/*.ts'`; the plugin ships comment and declaration patterns for Lua, JavaScript and TypeScript, Python, Go, Rust, Zig, Ruby, shell and C/C++, and a project adds or overrides a language as two regexes in that file. [Adopting in a code project](docs/ADOPTING.md) walks the whole path from first link to CI to graph.

## Day to day

Skills declare descriptions for the following requests. The table summarizes their instructions; actual host selection and model adherence require host validation.

| You say | Instructed workflow |
|---|---|
| "capture this page" | A source entry is written with the URL, version and topics. Duplicates are caught. |
| "what do I know about X?" | The vault is searched first. You're told how fresh the answer is and offered a re-check if it's past its interval. |
| "research X" | The skill checks the vault first and uses the web when more evidence is needed. It files durable findings as vault entries. |
| "what needs attention?" | A report of entries due for verification, excerpts with a problem, conclusions resting on aged evidence, entries nothing links to, and sources nobody has written up yet. |
| "teach me X" | A teaching workspace: a mission, a path and short lessons, in which you run commands in Docker or only read. Ask for long lessons to get quizzes, checked tasks and reference sheets. Every fact comes from the vault or a kept probe run, and a fresh reviewer agent fails any lesson that claims more than the evidence shows. |
| "gate this draft" | A fresh reviewer agent checks every claim against the vault entries on its evidence list, plus any contradicting entry it finds in the vault; the verdict is stored per unit of the file, so an edit reopens only the units it touches (the whole file for a draft with no units). |
| "verify this" | The entry is checked by a suitable method (re-fetching, cross-referencing, a local probe, or your say-so) and the result recorded. A wrong entry is marked as replaced by a corrected one. |
| "this function follows that entry" | A comment line above the declaration cites the entry, pinned to the version your project declares when the call is to a versioned dependency. The link is checked with the rest of the repo, and the gate reviews that one symbol, by its own line range, when its body changes or a pinned version needs a record. |

Web research runs protected where the host can start the restricted tools for the project vault. Where protected setup is unavailable, the skill warns before proceeding in unprotected mode and asks for consent if a user is present. See [Research and web pages](SECURITY.md#research-and-web-pages).

Explicit commands are listed in the reference. Agent workflows such as teaching and claims review also require their skill steps.

### Protected research permissions

The workers of a protected web research run declare five tools: `mcp__plugin_research-vault_desk__run_step`, `mcp__plugin_research-vault_desk__read_evidence`, `mcp__plugin_research-vault_desk__hand_in`, `WebFetch`, and `WebSearch`. On one Linux machine, in one interactive run in manual permission mode, the workers' calls to these tools brought permission prompts to the user, 27 of the 31 prompts of that run, and the run completed in protected mode. In one `claude -p` run on that machine with all five tools absent from `--allowedTools`, Claude Code refused the clerk's call, the workflow returned `setup-missing`, and no reader started. The recorded non-interactive runs that completed on that machine included all five tools in `--allowedTools`. In one interactive run on that machine in auto mode, no permission prompt appeared.

Each worker's agent file declares its tools; the flag is about permission to call them. Claude Code's help describes the flag as the list of tool names to allow, and it is given for the session, not for one worker: the recorded `claude -p` runs each supplied one list at launch. So expect a tool on it, `WebFetch` and `WebSearch` among them, to run without a prompt in the main conversation too, which keeps its other tools.

## Learning something

This section is for someone learning a topic rather than building software, and it assumes Claude Code. You need Node 24.12.0 or newer; the four install lines above are typed into Claude Code, and the command file of the last of them tells the agent to run `init`. On a first install, `init` records the vault as the default and prints a `RESEARCH_VAULT_PATH` line only when the vault would not be found without it (checked on macOS).

Start Claude Code in a project folder (a repo) you want the lessons kept in and say "teach me X". The teaching skill instructs the agent to bind the folder to your vault, then ask an interview as multiple-choice questions in its dialog, one per term or tool it needs to know about, in groups of up to four, and write a mission and a path of lessons from your answers. A new course has short lessons: pages of at most 450 words, one idea at a time, linked from a course page. Ask for long lessons if you want those; a course that has lessons keeps its format unless you ask to switch. Each lesson is a web page served on your own machine. In a course with only short lessons, the address `teach serve` prints and the `index.html` of an exported copy both open the course page. The rest of this paragraph is about long lessons. They have an index of every lesson and a navigation bar. Except in a reading course, concept, diagnose and review lessons carry a quiz whose score is recorded on the served page. In a Tasks course with a task environment, you work towards a result, check it with **Check my work** or `./check N`, and read the explanation afterwards. Hints and the solution open when you choose. The lesson format requires a reminder to ask follow-up questions in the terminal; answering them remains an agent task.

Profiles are `teach-profile` vault snippets that hold a draft `MISSION.md`, and `AUTHOR-INTERVIEW.md` guides people writing one, as described in [the learner interview of the `research-teach` skill](skills/research-teach/LEARNER-INTERVIEW.md#2-mission-first-the-interview-the-floor-the-path).

For the terminal workflow described here, start Claude Code in the project folder before beginning. Use `teach serve --labs` only with workspaces whose pages you trust; see [SECURITY.md](SECURITY.md#threat-model-in-one-line) for the limits. `teach serve` serves static files from the workspace's own `lessons/`, `reference/`, `assets/` and `brand/` folders, its `GLOSSARY.md`, and the pages in `short/`, a lesson there only while its present content has a passing claims verdict and, if it is hands-on, a passing replay. `teach export` makes a copy for opening from disk and refuses paths that resolve outside their allowed locations.

## How a vault is organized

Captured pages go in `sources/`, your take on them in `notes/`, and conclusions drawn across several notes in `synthesis/`. Code fragments, trial runs and open questions have folders of their own.

Notes point at their sources and syntheses at their notes, so the agent can trace what a conclusion rests on and what breaks when a source turns out to be wrong. The Obsidian export generates wikilink notes and graph configuration for opening in Obsidian.

## Learn more

- [Reference](docs/REFERENCE.md): commands and flags, where the vault lives, binding a repo, code links, extending the vocabulary, safety rules, design notes.
- [Adopting in a code project](docs/ADOPTING.md): the ordered steps from a vault in the repo to a cited function, a failing CI check, a gated symbol and a graph, with the join for your own graph tool in `examples/graph-dot.mjs`.
- [Migrating existing notes](docs/MIGRATION.md) · [Building your own orchestrator](docs/ORCHESTRATOR-INTEGRATION.md) · [Exporting for fine-tuning](docs/FINETUNING.md)
- [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE) © Andrew Brooks
