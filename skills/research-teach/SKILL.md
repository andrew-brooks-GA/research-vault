---
name: research-teach
description: Use when the user wants to learn a topic over multiple sessions in a vault-bound repo — "teach me X", "a lesson on X", "/research-teach", "I'm stuck on this passage", or a question about a lesson or learning record in a teaching workspace, or when a person wants to write a profile that learners start from. Owns the teaching workspace (mission, lessons, learning records) and wires it to the vault — resources are vault sources, every behaviour claim is probed, kept as evidence and gated by a fresh research-vault:claims-reviewer before the learner sees it. For a research question with no learner, use research-orchestrate.
argument-hint: "[what would you like to learn, or the passage you are stuck on]"
---
# Teaching from the vault

The pedagogy here is adapted from Matt Pocock's `teach` skill (mattpocock/skills, MIT). What this skill adds: facts live in the vault with a review date, and nothing reaches the learner that the recorded evidence does not support. A wrong lesson gets memorised, so the truth check is not optional.

## Invariants

Keep these after a compaction; the section named holds the detail.

- [SHORT-FORMAT.md](SHORT-FORMAT.md) holds the checks of a lesson page, and `teach status <page>` says which hold and what comes next. The `research-claims-gate` skill gates the page.
- Knowledge comes from the vault or the probe, never memory: search the vault before the web, and capture a page as a `source` before anything from it is taught or cited (PROBE-EVIDENCE.md).
- Write `evidence/NNNN/PLAN.md` before the probe. Never edit a claim line; append a `## Revisions` section (PROBE-EVIDENCE.md).
- Every behaviour claim is probed and kept as evidence: a program claim is run and the run captured as a `snippet` and an `experiment`, then `verify --method tool-probe`; document claims follow the page citation rules in [SHORT-FORMAT.md](SHORT-FORMAT.md#the-page). A run that exists only on disk is not evidence (PROBE-EVIDENCE.md).
- The learner's records are written through the CLI: `teach record add`, and `teach record supersede` for a record that turns out wrong, never an edit (Learner records).
- `GATE-LOG.md` is append-only.

## 0. Resolve paths once

- CLI: `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs"`. Use the full CLI path with the plugin directory written out in every command and give that path to every subagent, because the plugin-root variable is unset in Bash for both the controller and its subagents.
- Where a command in another file of this skill holds the plugin-root variable, write the plugin directory in its place.
- The repo must be vault-bound (`.research-vault.json`). If it is not, run `init --project` first and set `defaults.topics` to the topic. `teach serve` and `teach export` skip a workspace binding linked outside the workspace and continue discovery above it; report a refused bound vault (exit 2); do not bypass it with `--vault` or set `RESEARCH_VAULT_PATH` on the user's behalf. A binding can name a vault outside its folder when acknowledged with `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" trust` (`init --project` acknowledges the binding it writes), or when it matches the user's `RESEARCH_VAULT_PATH`, config pointer or OS default under the [binding rule](../../SECURITY.md#repository-bindings).
- Format files for the workspace documents live next to this file: [MISSION-FORMAT.md](MISSION-FORMAT.md), [PATH-FORMAT.md](PATH-FORMAT.md), [LEARNING-RECORD-FORMAT.md](LEARNING-RECORD-FORMAT.md), [GLOSSARY-FORMAT.md](GLOSSARY-FORMAT.md), [AUTHOR-INTERVIEW.md](AUTHOR-INTERVIEW.md).

## 1. The workspace

The directory `/research-teach` was run in. One mission per workspace.

| File | Holds | Who owns it |
|---|---|---|
| `MISSION.md` | Why the learner wants this; grounds every decision | learner state |
| `GLOSSARY.md` | Terms the learner can already use correctly | learner state |
| `learning-records/NNNN-slug.md` | What the learner has demonstrated; sets the zone of proximal development. Frontmatter the teach schema validates; written by `teach record add` | learner state |
| `NOTES.md` | Preferences, chapter progress | learner state |
| `GATE-LOG.md` | Reader verdicts, claims-gate decisions, and the path-edges record of what was proposed and taken; append-only | gate record |
| `short/` | The lessons and the course page ([SHORT-FORMAT.md](SHORT-FORMAT.md)) | view |
| `assets/` | `short.css`, `short.js` (copied from the skill) | view |
| `evidence/NNNN/` | The plan for lesson NNNN, with the probe programs and `run.sh` when it has a probe; a working folder, not evidence until captured | scratch |
| `evidence/NNNN/PLAN.md` | The plan written before the probe | scratch |
| `.teach-serve.json` | The running server's port and pid; gitignored | scratch |

Keep `learning-records/` as a real folder at its own place in the workspace. Keep `.teach-serve.json` as a regular file when present. Report a state refusal (exit 2); do not retry by following a link. The [security model](../../SECURITY.md#local-writers) describes these checks.

When you open a page through `teach serve`, three rules hold. Check `.teach-serve.json` itself without following links. If it is linked, non-regular or cannot be resolved inside the workspace, report it and stop this reuse flow before reading its PID or port; the server refuses such state with exit 2. When your Bash tool runs commands in a sandbox, do not start the server yourself. Do not stop a server the learner started.

There is no `RESOURCES.md`. Trusted sources are vault `source` entries (communities too, as sources with `authority_basis: community-report`); gaps are vault `question` entries; `search --topic <topic>` is the resource list.

## Steps of a session

Read a file when its step comes, not before.

1. **Mission.** When a person asks for help writing a profile, when `MISSION.md` is missing, vague or a draft, and before a change of the mission or of the lessons the path plans, read [LEARNER-INTERVIEW.md](LEARNER-INTERVIEW.md). Before an interviewed learner's lesson 1, `teach learner <workspace>` must exit 0; when it does not, follow item 7 of that file or, with no learner present, stop there and never confirm the mission yourself.
2. **Evidence.** Before you plan, capture or probe for a lesson, read [PROBE-EVIDENCE.md](PROBE-EVIDENCE.md). An interview's own searches and captures come before this step.
3. **A lesson, from its choice to its publication.** Follow [SHORT-FORMAT.md](SHORT-FORMAT.md), including [Open and hand over](SHORT-FORMAT.md#open-and-hand-over) to open it or give the learner a copy.
4. **What the learner shows or tells you.** Follow Learner records below.

## Learner records

- Write a learning record only on evidence of understanding, disclosed prior knowledge, a corrected misconception, or a mission shift (format file). Coverage is not learning. Use `teach record add --title <t> --kind <kind>` with `kind` `understanding`, `prior-knowledge`, `misconception` or `mission-shift`, plus `--lesson <id>` when a lesson produced the evidence.
- A record that turns out wrong is superseded, never edited: write the new record, then `teach record supersede <old id> --by <new id> --reason <text>`.
- Promote a term to `GLOSSARY.md` only once the learner uses it correctly.
