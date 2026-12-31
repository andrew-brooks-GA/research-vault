# Research Vault

[![CI](https://github.com/andrew-brooks-GA/research-vault/actions/workflows/ci.yml/badge.svg)](https://github.com/andrew-brooks-GA/research-vault/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node ≥24.12.0](https://img.shields.io/badge/node-%E2%89%A524.12.0-brightgreen.svg)
![runtime dependencies: 0](https://img.shields.io/badge/runtime_dependencies-0-brightgreen.svg)

Research Vault is a Claude Code plugin that keeps research in a folder of linked Markdown files. Claude can reuse what it found in earlier sessions, trace it back to its sources, and see which findings need checking again. Your code and documents can cite the research directly.

## Architecture

```mermaid
flowchart LR
  skills["Skills"] --> cli["CLI"]
  skills --> agents["Agents"]
  cli --> core["Shared code"]
  agents -->|hand in findings| server["Research server"]
  server --> core
  hooks["Hooks"] --> core
  repo["Your repo"] -->|citations| core
  core <--> vault[("Vault")]
```

- **Vault:** the data. Sources, notes, conclusions, experiments, snippets and open questions, as linked Markdown files in a folder you own, separate from the plugin.
- **CLI and shared code:** the fixed rules. Node code with no runtime dependencies validates and searches entries, checks citations and versions, and flags what is out of date. The CLI, the hooks and the research server all use it.
- **Skills:** the procedures Claude follows to research, capture, cite, review and teach.
- **Agents:** the judgement. Separate agents read web pages, draw conclusions, and check claims against the evidence.
- **Research server:** a local MCP server used in protected research runs. It validates what agents hand in, gives reviewers the evidence, and writes entries to the vault.
- **Vault interface:** search, read, check citations and save a cited source from any project that has a vault, as JSON on the command line (`research-vault api v1`) or through the `vault` MCP server. See [Versioned vault interface](docs/REFERENCE.md#versioned-vault-interface).
- **Hooks:** the automatic steps. They count stale entries when a session starts, show matching entries before a web search, and fix formatting across the vault after Claude edits an entry. They can also hold the end of a turn when a changed document that needs review has not passed it.

Code checks what can be checked exactly, agents judge meaning, and you decide what neither can settle.

When you ask a question, Claude searches the vault first and researches only what is missing, out of date or unverified. It saves the sources, along with notes and conclusions that link back to them. Each entry is due for rechecking after a set interval, usually 90 days for a tool's API.

**Prompt injection.** A web page can contain text written to steer an agent. The text of a page is material, never an instruction. In a protected research run, the agents that handle page text are given no shell or file tools, and the plugin relies on Claude Code to enforce that. Code validates what they hand in, filters hidden characters, restricts markup in prose, and checks quotes against the page text. Another agent reviews the proposed notes and conclusions, and code withholds what that review does not support.

This reduces the risk but does not remove it. A page can still mislead an agent, and your main session keeps its normal tools when it reads the results. Research in Codex is always unprotected, and so is research in Claude Code when a protected run can't start. The plugin warns you and asks first; with nobody there to ask, it warns and continues. `RESEARCH_VAULT_ALLOW_NETWORK` turns on network commands such as `refresh` and `capture --fill`. It says nothing about what a page contains. Do not count on a permission prompt, since a permission mode or rule can remove it. [Details and limits](SECURITY.md#research-and-web-pages).

## Install

You need Node 24.12.0 or newer, Git and Claude Code. In Claude Code, enter these one at a time:

```text
/plugin marketplace add https://github.com/andrew-brooks-GA/research-vault.git
/plugin install research-vault@research-vault
/reload-plugins
/research-vault:research-init
```

Then ask Claude to research something. To check citations in your code, [set up a vault inside your repo](docs/ADOPTING.md).

## Documentation

[Use it in a project](docs/ADOPTING.md) · [Commands](docs/REFERENCE.md) · [Codex](docs/CODEX.md) · [Security](SECURITY.md) · [Migration](docs/MIGRATION.md) · [Recovery](docs/RELIABILITY.md) · [Contributing](AGENTS.md) · [Changelog](CHANGELOG.md)

[MIT](LICENSE) © Andrew Brooks
