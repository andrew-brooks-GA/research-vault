# README.md Format

`README.md` lives at the workspace root, beside `MISSION.md`. It introduces the program to a learner who has not opened a lesson and says how to take it. `teach readme` drafts its last two sections; the author writes the rest. `teach serve` shows it at `/`, the address it prints, above the lesson index, when it is a regular file the server can read (a symlink is not followed). `teach export` puts it at the top of the copy's `index.html` the same way, with the body of `## How to take it` replaced (Rules). Export refuses a present README path whose real location is outside the workspace or cannot be resolved. See the [path-check limits](../../SECURITY.md#threat-model-in-one-line).

## Template

```md
# {Program title}

## What this is for
{What the learner will be able to do at the end, and who the program is for, in plain terms.}

## Before you start
- {One bullet per Known tool and Known term of MISSION.md's Floor, said so a newcomer can check themselves against it}

## How to take it
1. {How to get the plugin.}
2. {How to start `teach serve` and open the lesson index in a browser.}
3. {Where attempts are written.}

## Lesson map
| Group | Lessons | What it builds |
|---|---|---|
| {the group} | {its lesson ids, a review lesson marked (review)} | {what the group builds, in Floor words} |

## Labs
| Lesson | Files | Needs on the learner's machine | Fallback |
|---|---|---|---|
| {lesson id} | lessons/files/{folder}/ | {tools, access, and where any credentials come from} | {what to do on a machine that cannot run it} |
| {lesson ids} | labs/labs.json: {lab id} | {the lab's cost; env: its env names, or none} | {what to do on a machine that cannot run it} |
```

## Rules

- **Five sections, in this order, under these `##` headings.** A workspace with no lab files says so under `## Labs`.
- **Written for the learner.** Every term is a Known term or is said in plain words; a New to me term, or a term a lesson introduces, is not used. No link into the vault or `evidence/`, and no account of how the lessons were checked; those are for the author.
- **Draft the tables, then write the prose.** `teach readme [workspace]` prints `## Lesson map` with one row per group of built lessons, in the order of each group's first lesson, groups whose `Project:` lines share a title sharing one row: the Group cell is the title of the first `Project:` line at or after the lesson's `PATH.md` line, or `(no Project: line)` for a lesson with none or off the path; the Lessons cell lists the ids, each review lesson's followed by `(review)`; the last cell is empty. Then `## Labs`, with one row per directory under `lessons/files/`: the built lesson whose number begins the directory's name, `lessons/files/<directory>/`, and two empty cells, the Lesson cell empty when no built lesson matches, then one row per lab of a valid `labs/labs.json` (LESSON-FORMAT.md, Labs): the built lessons whose lab section names it, `labs/labs.json: <id>`, `<cost>; env: <names or none>` with each `|` of the cost written `\|`, and an empty cell; or the line ``No lesson ships files under `lessons/files/`.`` when there is no row. It writes nothing. Redirect it into `README.md`, rewrite a Group cell that uses a lesson's term, and fill the empty cells.
- **How to take it, as numbered steps.** One action per step: guidance, not tested. One action in each step, in the order the learner does them; `teach serve` and `teach export` show a line that starts with a number and a full stop as an item of a numbered list.
- **How to take it, in an exported copy.** Write the section for a learner using `teach serve`. In a copy written by `teach export`, which has no server, `index.html` shows `Open the lessons below in order. Your quiz answers are kept in this browser; use Export my results on the Progress page and send the file to your instructor.` or just `Open the lessons below in order.` for a reading course (`SKILL.md` section 2, item 3), in place of the section's body; the file itself is unchanged.
- **Gated like a lesson.** `teach lint`, then the `lesson-reader` in README mode, then the claims gate. Once every `PATH.md` line has a lesson, `teach next` prints `readme: missing`, `readme: ungated` or `readme: ok` after `fringe: complete`: no `README.md` regular file that resolves inside the workspace, no `PASS` or `MERIT` for its current content (or no ledger to read), or one. `teach next` accepts an in-workspace link to a regular README.

## Commands

Pasteable commands: guidance, not tested. Expected output: guidance, not tested. One action per step: guidance, not tested.

A course with any format 2 lesson or draft must classify every README code fence. Courses containing only published format 1 lessons keep the existing README checks.

Use `sh command=<id>` for a runnable command and a following `text expect=<id>` fence for its non-empty result. IDs are unique local IDs, using lowercase letters, digits and hyphens, starting with a letter. Use `command=<id> incomplete` when a value is blank. Silent commands say “No output”. Use `code` or `output` metadata for non-command fences.

````markdown
1. Inspect the example.

```sh command=readme-inspect
fxctl run 2
```

```text expect=readme-inspect
12
```
````

The renderer escapes all contents and produces the same linked command/result elements as a lesson. Raw HTML stays text. Copy and Run never include the expected result; an incomplete command is not runnable. Keep one action per numbered instruction and place its result immediately after it.

For courses using format 2, lint reports `LESSON_COMMAND_MARKUP` for unclassified fences, duplicate command IDs and unmarked blanks, `LESSON_COMMAND_EXPECT` for missing, empty, duplicate or mismatched results, and `LESSON_STEP_PROMPT` for prompts in commands.

## What lint checks

`teach lint` reads `README.md` when the workspace has one. Fenced code and the target of an inline Markdown link are not read for terms.

- `README_TERM_NOT_INTRODUCED`, a finding: a term on the Floor's New to me list or in a lesson's `data-introduces` that is not a Known term, with the same term regex as `LESSON_TERM_NOT_INTRODUCED`.
- `WARN_README_EVIDENCE_LINK`, advisory: a vault entry's id outside code, or an inline Markdown link outside code whose target is under `evidence/` or in the vault, once per link target as written; a reference-style link and an `<a href>` are not read. Advisory because `gate evidence` lists the entries a draft cites, so an id may be what one of its claims needs.
- `WARN_README_SECTION_MISSING`, advisory: one of the five `##` headings is absent.
