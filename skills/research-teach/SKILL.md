---
name: research-teach
description: Use when the user wants to learn a topic over multiple sessions in a vault-bound repo — "teach me X", "a short lesson on X", "/research-teach", "I'm stuck on this passage", or a question about a lesson, reference doc or learning record in a teaching workspace, or when a person wants to write a profile that learners start from. Owns the teaching workspace (mission, lessons, reference docs, learning records) and wires it to the vault — resources are vault sources, reference facts are vault notes, every behaviour claim is probed, kept as evidence and gated by a fresh research-vault:claims-reviewer before the learner sees it. For a research question with no learner, use research-orchestrate.
argument-hint: "[what would you like to learn, or the passage you are stuck on]"
---
# Teaching from the vault

The pedagogy here is adapted from Matt Pocock's `teach` skill (mattpocock/skills, MIT). What this skill adds: facts live in the vault with a review date, and nothing reaches the learner that the recorded evidence does not support. A wrong lesson gets memorised, so the truth check is not optional.

## Invariants

Keep these after a compaction; the section named holds the detail.

- A short page (`short/`) is outside the rules below about the reader and `teach publish`: [SHORT-FORMAT.md](SHORT-FORMAT.md) holds its checks, and `teach status <page>` says which hold and what comes next. The claims gate applies to it as to any lesson.
- Get `teach lint` clean, pass the fit gate where it applies, and get `READS` from a fresh `research-vault:lesson-reader` or follow the third-round procedure in LONG-BUILD.md §5. Have `research-claims-gate` record `PASS` or `MERIT`, then run `teach publish` before opening the lesson (LONG-BUILD.md §5).
- Dispatch the reader with a prompt that is exactly the lesson's absolute path and nothing else. On `REVISE`, fix the lesson, run `teach lint`, and dispatch a fresh reader (LONG-BUILD.md §5).
- Reference docs and the workspace `README.md` go through lint, the fresh reader and the claims gate. After any revision, lint and gate again (LONG-BUILD.md §5).
- Knowledge comes from the vault or the probe, never memory: search the vault before the web, and capture a page as a `source` before anything from it is taught or cited (PROBE-EVIDENCE.md).
- Write `evidence/NNNN/PLAN.md` before the probe. Never edit a claim line; append a `## Revisions` section (PROBE-EVIDENCE.md).
- Every behaviour claim is probed and kept as evidence: a program claim is run and the run captured as a `snippet` and an `experiment`, then `verify --method tool-probe`; a document claim cites its captured `source` and `note`. A run that exists only on disk is not evidence (PROBE-EVIDENCE.md).
- The learner's records are written through the CLI: `teach record add`, and `teach record supersede` for a record that turns out wrong, never an edit. Attempts are written by `teach serve`, `teach check`, `teach attempt add` or `teach attempt import`, never edited (§1; LONG-BUILD.md §5, §6).
- Record each reader verdict in `GATE-LOG.md` under the lesson's heading; the file is append-only (§1; LONG-BUILD.md §5).

## 0. Resolve paths once

- CLI: `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs"`. Use the full CLI path with the plugin directory written out in every command and give that path to every subagent, because the plugin-root variable is unset in Bash for both the controller and its subagents.
- Where a command in another file of this skill holds the plugin-root variable, write the plugin directory in its place.
- The repo must be vault-bound (`.research-vault.json`). If it is not, run `init --project` first and set `defaults.topics` to the topic. `teach serve`, `teach export` and the completed-path README check in `teach next` skip a workspace binding linked outside the workspace and continue discovery above it; report a refused bound vault (exit 2); do not bypass it with `--vault` or set `RESEARCH_VAULT_PATH` on the user's behalf. A binding can name a vault outside its folder when acknowledged with `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" trust` (`init --project` acknowledges the binding it writes), or when it matches the user's `RESEARCH_VAULT_PATH`, config pointer or OS default under the [binding rule](../../SECURITY.md#repository-bindings).
- Format files for the workspace documents live next to this file: [MISSION-FORMAT.md](MISSION-FORMAT.md), [PATH-FORMAT.md](PATH-FORMAT.md), [LEARNING-RECORD-FORMAT.md](LEARNING-RECORD-FORMAT.md), [GLOSSARY-FORMAT.md](GLOSSARY-FORMAT.md), [LESSON-FORMAT.md](LESSON-FORMAT.md), [README-FORMAT.md](README-FORMAT.md), [AUTHOR-INTERVIEW.md](AUTHOR-INTERVIEW.md). The shared lesson components are in `assets/` next to this file.

## 1. The workspace

The directory `/research-teach` was run in. One mission per workspace.

| File | Holds | Who owns it |
|---|---|---|
| `MISSION.md` | Why the learner wants this; grounds every decision | learner state |
| `GLOSSARY.md` | Terms the learner can already use correctly | learner state |
| `learning-records/NNNN-slug.md` | What the learner has demonstrated; sets the zone of proximal development. Frontmatter the teach schema validates; written by `teach record add` | learner state |
| `attempts/` | What the learner scored on a quiz, and what a check of a checked task found when it differs from the last one, or which answer was given; written by `teach serve`, `teach check`, `teach attempt add` or `teach attempt import`, never edited | learner state |
| `NOTES.md` | Preferences, a requested lesson format, chapter progress | learner state |
| `GATE-LOG.md` | Fit verdicts, lesson reader verdicts and the third-round decision, claims-gate decisions, and the path-edges record of what was proposed and taken; append-only | gate record |
| `drafts/NNNN-slug.html` | Lesson page under construction and review | build and gate |
| `lessons/NNNN-slug.html` | One tightly scoped win each | view |
| `reference/*.html` | Compressed essence, printable, revisited | view of vault notes |
| `README.md` | Introduces the program to a learner who has not opened a lesson ([README-FORMAT.md](README-FORMAT.md)) | view |
| `assets/` | `lesson.css`, `quiz.js` (copied from the skill), other reusable components | view |
| `brand/` | The organisation's name, logo, colours, fonts and footer for every page: `brand.json` and the files it names ([BRAND-FORMAT.md](BRAND-FORMAT.md)) | view |
| `evidence/NNNN/` | The plan for lesson NNNN, with the probe programs and `run.sh` when it has a probe; a working folder, not evidence until captured | scratch |
| `evidence/NNNN/PLAN.md` | The plan written before the probe | scratch |
| `evidence/NNNN/requirements.json` | A checked task's requirements, each with its id, text, records and page to read ([LESSON-FORMAT.md](LESSON-FORMAT.md), Checked task) | view |
| `check` | In a course of long lessons, the wrapper that runs `teach check` from the workspace root; holds this machine's plugin path; gitignored | scratch |
| `.teach-serve.json` | The running server's port and pid; gitignored | scratch |
| `.teach-fit/<fit hash>/rubric.md` | Fit reader rubric with learner interview answers. Keep `.teach-fit/` gitignored. | scratch |

Keep `learning-records/` and `attempts/` as real folders at their own places in the workspace. Keep `.teach-serve.json` as a regular file when present. Report a state or attempt-destination refusal (exit 2; HTTP 500 for a refused server attempt); do not retry by following a link. The [security model](../../SECURITY.md#local-writers) describes these checks.

When you open a page through `teach serve`, in either format, three rules hold. Check `.teach-serve.json` itself without following links. If it is linked, non-regular or cannot be resolved inside the workspace, report it and stop this reuse flow before reading its PID or port; the server refuses such state with exit 2. When your Bash tool runs commands in a sandbox, do not start the server yourself. Do not stop a server the learner started.

There is no `RESOURCES.md`. Trusted sources are vault `source` entries (communities too, as sources with `authority_basis: community-report`); gaps are vault `question` entries; `search --topic <topic>` is the resource list. The facts a reference doc compresses live in a vault `note` so they carry a review date; the HTML is a rendering of that note.

## Steps of a session

Read a file when its step comes, not before.

1. **Format, before the interview.** A new course is short unless the person asks for long lessons; a course with lessons keeps its format unless asked to switch. Write either request in `NOTES.md`, which decides. With none noted, a page in `lessons/` or `drafts/` means long, and pages only in `short/` mean short. With no page, but a mission `Depth:` other than `reading`, ask which and note the answer. A path line with a built long lesson stays long; build every other line in the course's format. For short, follow [SHORT-FORMAT.md](SHORT-FORMAT.md) in place of [LONG-BUILD.md](LONG-BUILD.md). Its pages go in `short/`, which the fit gate does not read.
2. **Mission.** When a person asks for help writing a profile, when `MISSION.md` is missing, vague or a draft, and before a change of the mission or of the lessons the path plans, read [LEARNER-INTERVIEW.md](LEARNER-INTERVIEW.md). Before an interviewed learner's lesson 1, in either format, `teach learner <workspace>` must exit 0; when it does not, follow item 8 of that file or, with no learner present, stop there and never confirm the mission yourself.
3. **Evidence, in either format.** Before you plan, capture or probe for a lesson or a reference doc, read [PROBE-EVIDENCE.md](PROBE-EVIDENCE.md). An interview's own searches and captures come before this step.
4. **A long lesson, from its choice to its publication.** Read [LONG-BUILD.md](LONG-BUILD.md). It names the parts of [LESSON-FORMAT.md](LESSON-FORMAT.md) to follow. Before the plan of a lesson with a checked task, a lab or a terminal recording, and when a learner wants their own tooling in a lab they received, read [TASK-AND-LAB.md](TASK-AND-LAB.md) too.
5. **Other work in a course of long lessons.** Each time you start work there, a new workspace included, write the `check` wrapper as LONG-BUILD.md says first. Read that file also when the learner comes back with a question, a score or an answer, for a review lesson, a reference doc or the workspace `README.md`, and to open a published lesson.
6. **A copy for a learner without the plugin, in either format.** Read the paragraph on export near the end of LONG-BUILD.md §5.
7. **What the learner shows or tells you.** Follow Learner records below.

## Learner records

- Write a learning record only on evidence of understanding, disclosed prior knowledge, a corrected misconception, or a mission shift (format file). Coverage is not learning. Use `teach record add --title <t> --kind <kind>` with `kind` `understanding`, `prior-knowledge`, `misconception` or `mission-shift`, plus `--lesson <id>` when a lesson produced the evidence.
- A record that turns out wrong is superseded, never edited: write the new record, then `teach record supersede <old id> --by <new id> --reason <text>`.
- Promote a term to `GLOSSARY.md` only once the learner uses it correctly.
