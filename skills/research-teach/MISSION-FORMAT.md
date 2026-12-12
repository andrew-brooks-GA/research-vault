<!-- Adapted from the `teach` skill in mattpocock/skills (MIT, (c) 2026 Matt Pocock). -->

# MISSION.md Format

`MISSION.md` lives at the workspace root. It captures the _reason_ the user is learning this topic. Every teaching decision (what to teach next, which resources to surface, which exercises to design) should trace back to this document.

## Template

```md
# Mission: {Topic}

## Why
{1-3 sentences. The concrete real-world goal the user is chasing. What changes in their life or work when they have this skill? Avoid abstract framings like "to understand X"; push for the underlying outcome.}

## Success looks like
- {A specific, observable thing the user will be able to do}
- {Another specific thing}
- {…}

## Proof
- 1: {explain, apply or do: how the first success line will be proved}
- 2: {one bullet for each success line, by its number}

## Floor
### Known tools
- {One tool per bullet that the course would otherwise teach and the learner said, unasked, that they already use, e.g. kubectl or a spreadsheet. Lessons may run only these, the tools this or an earlier lesson teaches (`data-teaches`) and the tools a lesson gives (`data-gives`)}
### Known terms
- {One term per bullet the learner wrote a correct definition of in the interview, or picked one of where a pick is enough (Rules), e.g. Service and Endpoints}
### New to me
- {One term per bullet the mission needs and the learner did not show. Every one gets a PATH.md line before any lesson uses it}

## Constraints
- Draft: {the profile entry id; only while awaiting the learner's confirmation}
- Depth: {one of the three values in SKILL.md section 2, item 3, which also says how to read older values; when set}
- {Session length, time, budget, prior commitments, anything that bounds the approach; each such bullet becomes a line of the fit rubric}
- Task environment: {kind on this machine, a cluster I can reset; written only when item 3 of the interview in SKILL.md asks the task question and the learner names one}
- Hints: {always or on request}
- Path reviews: {yes or no}
- Reminders: {none or every <N> days}

## Out of scope
- {Adjacent topics the user explicitly does not want to chase right now, protecting the zone of proximal development}
```

## Rules

- **One mission per workspace.** If the user wants to learn two unrelated things, that is two workspaces.
- **Concrete over abstract.** "Run a half marathon by October" beats "get fitter." "Ship a Rust CLI to my team" beats "learn Rust."
- **Push back on vagueness.** If the user cannot articulate why, interview them before writing anything. A bad mission is worse than no mission.
- **Revise when reality shifts.** Missions change. When the user's goal moves, update this file: don't leave a stale mission steering future sessions.
- **Scope first, then the floor.** Ask what the sessions should include and leave out before asking about any tool or term; then check only the tools and terms that scope needs. A tool the learner uses but no lesson needs stays out of the Floor.
- **The Floor is what the learner showed, not rated.** Check each term the scope needs with one dialog question (`SKILL.md` section 2, item 4). A correct sentence of the learner's own goes to Known terms. A correct pick is recognition: for a term a success line rests on, and for every term when the learner has not done this kind of thing before, it goes to New to me; for any other term it goes to Known terms, and the first lesson that uses the term still defines it in one sentence. Anything else goes to New to me. The `prior-knowledge` record says whether a Known term was recognised or produced. The interview asks about no tool (item 5): a tool the path teaches is written as new unless the learner has said, unasked, that they already use it, which puts it under Known tools; any other tool a lesson needs is not part of the Floor, and the lesson gives its commands (`data-gives`). The learner's answer on whether they have done this kind of thing before is a sentence in the `The learner:` paragraph under `## Why`, never a bullet under `## Constraints`. `teach lint` enforces both lists.
- **Three preferences, in a fixed form.** The interview does not ask them. It writes one bullet for each under `## Constraints` as a default and states it to the learner (`SKILL.md` section 2, the paragraph on preferences): `Hints: always`, `Path reviews: yes` and `Reminders: every 7 days`, and for a reading course `Hints: always`, `Path reviews: no` and `Reminders: none`. A bullet already stored is honoured. The forms: `- Hints: always` or `- Hints: on request`; `- Path reviews: yes` or `- Path reviews: no`; `- Reminders: none` or `- Reminders: every <N> days`, N a whole number from 1 to 3650 (`every 1 day` also). Any spaces may follow the colon. A bullet named `hints`, `path reviews` or `reminders` in any letter case is read only when it is spelled as here, and a second bullet of one name is never read; `teach lint` reports `MISSION_PREF_INVALID` for each such bullet under `## Constraints` that it does not read. With no bullet read, the answer the tool takes is `always`, `no` or `none`, and `teach next` lists that preference on its `preferences-unset:` line (the default answers are on its `preferences:` line). With `Reminders: every <N> days`, an active record written before the date N days ago is `review-due` when no attempt on or after that date names it or is on a lesson whose quiz tests it (a checked task's attempt counts only for the records its `tested` list names); with `none`, no record is. With `Path reviews: yes`, `PATH.md` plans review lines. To change a default, edit its bullet; that is not a mission shift.
- **Each success line records how it will be proved.** `## Proof` holds one bullet for each success line, by the line's number as `teach next` prints it, counted from 1 in file order: `- 1: do`. The success lines themselves do not change, and no line of the fit rubric reads this section. The levels, in rising order: `explain`, the learner shows they can say what it is and why, by answering questions on what the lesson taught; `apply`, the learner answers questions on an object the lesson did not show; `do`, the learner does it unaided, in a checked task. They correspond to the older Depth answers `explain it with a diagram`, `apply it to a case` and `do it unaided`. The interview sets them by rule (`SKILL.md` section 2, the read-back after item 5). A lesson can prove a success line when its `PATH.md` line names the line in `serves:` and the lesson holds an activity for the level or a higher one: a quiz for `explain`; for `apply` a quiz item on an object the lesson did not show, which `teach lint` cannot judge, so for the lint any quiz counts (`LESSON-FORMAT.md`, Quiz data, has the author's rule); for `do` a checked task, a `task` lesson or a checked project, which the lint reads as a lesson with `evidence/NNNN/requirements.json`. A `complete` block and a `connect` prompt prove no level. A line is proved when such a lesson is built and its latest attempt is a quiz with every item right or, for any level, a check with every requirement `ok`; `teach next`, `teach progress` and the served Progress page show each line as `proved` or `not yet`. `teach lint` warns, and nothing blocks publishing: `WARN_PROOF_MISSING` once for a mission with success lines and no `## Proof` section, and with the section once for each success line no bullet names; `WARN_PROOF_LEVEL` for a bullet that is not `<n>: <level>` with the number of a success line and one of the three levels, or that repeats a line; `WARN_PROOF_UNPROVABLE` for a line with a level that a path line serves and no built lesson can prove.
- **Keep it short.** If `MISSION.md` runs past a screen, it has stopped being a compass and started being a plan.

## Drafts and profiles

A profile is a draft mission with `## Why`, `## Success looks like` and `## Out of scope` filled in, and the three Floor headings with nothing under them. It may be about a topic and name no kind of learner. It is whole and extends no other profile; to make a variant, copy one and edit it.

Keep it as a vault snippet with the topic `teach-profile`, the mission in a fenced block and an optional path in a second fenced block. Write the blocks to a file, with one line of prose above them if wanted, both fenced as `md`. Run `capture --type snippet --language markdown --title "Profile: <subject>" --topics teach-profile --domain <a domain from the vault's taxonomy.json> --summary <one sentence> --body-file <file>`. With no `--domain`, one trial's entry got `software-engineering`. Before capture, write the mission block to `MISSION.md` and the path block, if present, to `PATH.md` in an empty folder and run `teach lint <folder>`. Capture when it prints `lint: clean`. Give that topic to profiles and to no other entry, and give a profile no topic of its subject. In one probe, `search --topic teach-profile` then listed the profile and no other entry, and `search --topic <the subject's topic>` did not list it; `search --text` on a word of its title did. Name the subject in the profile's title. To replace a profile with a newer one, capture the newer one and run `verify --id <old> --method human-spot-check --result outdated --superseded-by <new>`. In one probe, on a profile kept as a snippet, `search` then listed the newer one and not the older.

When a workspace starts from a profile, write `- Draft: <entry id>` under `## Constraints`; remove it when the learner confirms. A profile may set `- Depth: <value>` there using one of the values in `SKILL.md` section 2, item 3. `teach lint` reports `MISSION_PREF_INVALID` for a `Depth:` bullet whose value is neither one of those three nor an older value that item names, and for a bullet whose key is `depth` in another letter case or spacing: the kind of course is not read from either.

| Option | Where it is written | When not set |
|---|---|---|
| Depth | `Depth:` under `## Constraints` | Item 3 of the interview in `SKILL.md` asks which of the three kinds the learner wants, with one suggested; a value that a profile set is the suggestion |
| Proof levels | `## Proof`, one bullet for each success line | The read-back after item 5 sets a level for each success line by rule and states it; levels that a profile set stand, and the learner may change one by saying so |
| Session length | A free bullet under `## Constraints` | The interview asks for a number of minutes |
| Hints | `Hints:` under `## Constraints`, in the form above | Write the default `Hints: always` and state it: a hint shows straight away when a check fails |
| Path reviews | `Path reviews:` under `## Constraints`, in the form above | Write the default `Path reviews: yes` and state it: reviews are planned into the path (`no` in a reading course) |
| Reminders | `Reminders:` under `## Constraints`, in the form above | Write the default `Reminders: every 7 days` and state it: the things due are listed every 7 days (`none` in a reading course) |

The Floor and the task environment are never set by a profile; the learner answers them.

For one fixed course, build the workspace and export it. In that workspace put every term of the scope under "New to me", keep the author's options as they are, and do not answer the Floor questions for the learners.

Example profile mission:

```md
# Mission: Paper folding

## Why
Make a small gift by hand.

## Success looks like
- Fold a paper boat from a square sheet without help.

## Proof
- 1: do

## Floor
### Known tools
### Known terms
### New to me

## Constraints
- Session length: 15 minutes

## Out of scope
- Cutting or gluing paper.
```
