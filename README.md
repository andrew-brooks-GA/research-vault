# Research Vault

**Look it up once. Keep the answer, the source, and the date you checked it.**

[![CI](https://github.com/andrew-brooks-GA/research-vault/actions/workflows/ci.yml/badge.svg)](https://github.com/andrew-brooks-GA/research-vault/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node ≥24.12.0](https://img.shields.io/badge/node-%E2%89%A524.12.0-brightgreen.svg)
![runtime dependencies: 0](https://img.shields.io/badge/runtime_dependencies-0-brightgreen.svg)

You researched it. You made a decision. Three months later: *why did we do it this way?*

Research Vault is a Claude Code plugin that saves the answer in a folder of Markdown files, next to where it came from. Your code can point to it, and you can find out when it needs another look.

**Just want to try it?** [Three steps, start here](#try-it).

## What you can ask for

| Say this to Claude | What you get |
|---|---|
| "Research how other teams handle webhook retries." | An answer with sources, saved for next time |
| "Save this page and what we learned from it." | A dated note you can find again |
| "What needs another look?" | The notes that are due for a check |
| "Check this design doc against our notes." | The claims your notes don't back up |
| "Teach me how retries can go wrong." | Short lessons built on the same evidence |

Use one. Ignore the rest until you need them.

## What it looks like in your code

**1. You leave a comment** that names a saved note and the version it's about:

```ts
// Stripe makes no retries by default, per 2026-12-29-stripe-node-automatic-retries@stripe=12.18.0
export async function createCustomer(stripe, details) {
  return retryThreeTimes(() => stripe.customers.create(details));
}
```

**2. Someone upgrades Stripe to version 13,** which [retries some failed requests by itself](https://github.com/stripe/stripe-node/wiki/Migration-guide-for-v13). Your code didn't change. Now both can retry the same request.

**3. The `check` command points at the function:**

```text
STALE     src/customers.ts:1 createCustomer  2026-12-29-stripe-node-automatic-retries  (stripe 12.18.0 -> 13.0.0; verification required)
```

Stale means "look again", not "broken". Still fine? Update the version in the comment. Not fine? You know which function to fix.

In CI, `check --check` fails the build on a mismatch like this. [Set it up in your project](docs/ADOPTING.md).

## What happens when you ask it to research something

1. **It checks your notes first.** Already answered and up to date? It stops there.
2. **It asks what you want.** Which kinds of sources, how wide to search, and whether to keep copies of the pages.
3. **Up to eight AI readers go to work,** each on one kind of source, such as official docs, issue trackers or blog posts.
4. **Code checks the quotes.** Do those words really appear in the page's text?
5. **One agent draws conclusions. Another checks them** against the evidence.
6. **You get the answer. Your vault keeps the work:** sources, notes, conclusions and any open questions.

Next time, you start from there instead of from zero.

That's how it runs in Claude Code. In Codex, one agent works through the research in order, without the protected web readers.

## Try it

You need **Node 24.12.0 or newer**, **Git** and **Claude Code**. It's tested on Linux and macOS.

Research, reviews and lessons use model tokens, sometimes across several agents.

**1. Add the plugin.** In Claude Code, enter these one at a time:

```text
/plugin marketplace add https://github.com/andrew-brooks-GA/research-vault.git
/plugin install research-vault@research-vault
/reload-plugins
/research-vault:research-init
```

The last one sets up your vault and shows you where it is.

**2. Save something:**

> "Save https://github.com/stripe/stripe-node/wiki/Migration-guide-for-v13 as 'Stripe retries', and note what it says about them."

**3. Find it again:**

```text
/research-vault:research-search --text Stripe
```

See "Stripe retries" in the results? **It works. You can stop here.**

## Why you can trust what's in it

- **Every note leads back to its source.** Open it and see for yourself.
- **Code checks the simple facts:** does the note exist, does the version match, is the quote real?
- **A fresh reviewer checks research and lessons.** It didn't write them, and it has to check the claims against the evidence.
- **You can see which notes are getting old.** Each note gets a review interval, such as 90 days for facts about a tool or three years for fundamentals.
- **It's plain files in a folder you own.** Read them, fix them, put them in Git.

[What it writes, what leaves your machine, and how web research is protected](SECURITY.md).

## Where to next

| I want to… | Go to |
|---|---|
| Link notes to my code, or add the CI check | [Use it in a project](docs/ADOPTING.md) |
| Use it with Codex | [Codex guide](docs/CODEX.md) |
| Skip the AI and use the command line | [Running the CLI](docs/REFERENCE.md#running-the-cli) |
| Look up a command | [All commands](docs/REFERENCE.md#commands) |
| Bring in notes I already have | [Migration](docs/MIGRATION.md) |
| Fix something that got interrupted | [Recovery](docs/RELIABILITY.md) |
| Contribute | [Contributor guide](AGENTS.md) |
| See what's new | [Changelog](CHANGELOG.md) |

[MIT](LICENSE) © Andrew Brooks
