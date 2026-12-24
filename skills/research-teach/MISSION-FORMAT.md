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

## Floor
### Known tools
- {One tool per bullet the learner runs daily, e.g. kubectl or a spreadsheet. Unless the course is about it, also the tool the task environment names, as `docker (runs the lessons; assumed, not asked)`. Lessons may run only these and the tools this or an earlier lesson teaches (`data-teaches`)}
### Tools tried
- {One tool per `have run it` answer. Assume only that they have run it. Teach its use on or before first use. Omit this heading when empty.}
### Known terms
- {One term per bullet the learner picked or wrote a correct definition of in the interview, e.g. Service and Endpoints}
### New to me
- {One term per bullet the mission needs and the learner could not define. Every one gets a PATH.md line before any lesson uses it}
### Background
- {What the learner said they have already done that is close to this subject, in their words; `nothing like it` when so}

## Constraints
- Draft: {the profile entry id; only while awaiting the learner's confirmation}
- Depth: {one of the three values in LEARNER-INTERVIEW.md, item 3, which also says how to read older values; when set}
- {Time, budget, prior commitments, learning preferences, anything that bounds the approach}
- Task environment: {Docker on this machine; in a long course also a cluster I can reset; written only when item 3 of LEARNER-INTERVIEW.md asks the task question and the learner names one}
- Hints: {always or on request}

## Out of scope
- {Adjacent topics the user explicitly does not want to chase right now, protecting the zone of proximal development}
```

## Rules

- **One mission per workspace.** If the user wants to learn two unrelated things, that is two workspaces.
- **Concrete over abstract.** "Run a half marathon by October" beats "get fitter." "Ship a Rust CLI to my team" beats "learn Rust."
- **Push back on vagueness.** If the user cannot articulate why, interview them before writing anything. A bad mission is worse than no mission.
- **Revise when reality shifts.** Missions change. When the user's goal moves, update this file: don't leave a stale mission steering future sessions.
- **Scope first, then the floor.** Ask what the sessions should include and leave out before asking about any tool or term; then check only the tools and terms that scope needs. A tool the learner uses daily but no lesson needs stays out of the Floor.
- **Background is the learner's own account.** Item 5 of the interview (`LEARNER-INTERVIEW.md`) also asks what the learner has already done that is close to the subject, and writes the answer under `### Background` in their words. It is reported, not checked, and the `prior-knowledge` record says so. A profile leaves the heading empty.
- **The Floor's terms are what the learner showed, not rated; its tools are what they reported, but for one marked `assumed, not asked`.** Check each term the scope needs with one dialog question (`LEARNER-INTERVIEW.md`, item 4); a correct pick or sentence goes to Known terms, anything else to New to me, and the `prior-knowledge` record says whether a Known term was recognised or produced. Ask "daily, have run it, or never" for each tool a lesson will run, but not for the one the task environment names, unless the course is about it (item 5). `teach lint` enforces both lists.
- **The hints preference, in a fixed form.** Item 7 of the interview (`LEARNER-INTERVIEW.md`) writes one bullet under `## Constraints`: `- Hints: always` or `- Hints: on request`. Any spaces may follow the colon. A bullet named `hints` in any letter case is read only when it is spelled as here, and a second one is never read; `teach lint` reports `MISSION_PREF_INVALID` for each such bullet under `## Constraints` that it does not read, when the bullet starts with `-`, `*` or a number and a full stop. With no bullet read, the answer is `always`, and `teach next` prints `preferences-unset: hints` (the default answer is on its `preferences:` line). To change the answer, edit the bullet; that is not a mission shift. An older mission may hold `Path reviews:` and `Reminders:` bullets: no preference is read from them, so do not act on them.
- **Keep it short.** If `MISSION.md` runs past a screen, it has stopped being a compass and started being a plan.

## Drafts and profiles

A profile is a draft mission with `## Why`, `## Success looks like` and `## Out of scope` filled in, and four Floor headings with nothing under them: Known tools, Known terms, New to me and Background. It may be about a topic and name no kind of learner. It does not say whether lessons are short or long: the course does. It is whole and extends no other profile; to make a variant, copy one and edit it.

Keep it as a vault snippet with the topic `teach-profile`, the mission in a fenced block and an optional path in a second fenced block. Write the blocks to a file, with one line of prose above them if wanted, both fenced as `md`. Run `capture --type snippet --language markdown --title "Profile: <subject>" --topics teach-profile --domain <a domain from the vault's taxonomy.json> --summary <one sentence> --body-file <file>`. With no `--domain`, one trial's entry got `software-engineering`. Before capture, write the mission block to `MISSION.md` and the path block, if present, to `PATH.md` in an empty folder and run `teach lint <folder>`. Capture when it prints `lint: clean`. Give that topic to profiles and to no other entry, and give a profile no topic of its subject. In one probe, `search --topic teach-profile` then listed the profile and no other entry, and `search --topic <the subject's topic>` did not list it; `search --text` on a word of its title did. Name the subject in the profile's title. To replace a profile with a newer one, capture the newer one and run `verify --id <old> --method human-spot-check --result outdated --superseded-by <new>`. In one probe, on a profile kept as a snippet, `search` then listed the newer one and not the older.

The options a profile may set:

| Option | Where it is written | When not set, ask the learner | In a short course |
|---|---|---|---|
| Depth | `- Depth: <value>` under `## Constraints`, one of the values in `LEARNER-INTERVIEW.md`, item 3 | Item 3 asks which kind the learner wants, with one suggested; a value that a profile set is the suggestion | Keep `reading`, which item 3 then suggests. Take out any other value, older ones too: a short course saves no quiz scores and has no task that a script checks |
| Session length and how the learner learns best | Session length and `- Learns best: <answer>` as separate bullets under `## Constraints` | Item 6: session length and how they learn best | Keep both |
| Hints | `Hints:` under `## Constraints`, in the form above | Item 7: whether to show a hint straight away when a check fails | Take it out: item 7 writes `on request`, unasked |

The Floor and the task environment are never set by a profile; the learner answers them.

For one fixed course, build the workspace and export it. In that workspace put every term of the scope under "New to me", keep the author's options as they are, and do not answer the Floor questions for the learners.

Example profile mission:

```md
# Mission: Paper folding

## Why
For a person who has never folded paper. They can make a small gift by hand.

## Success looks like
- Fold a paper boat from a square sheet without help.

## Floor
### Known tools
### Known terms
### New to me
### Background

## Constraints
- Depth: tasks first
- Session length: 15 minutes
- Learns best: example first
- Hints: on request

## Out of scope
- Cutting or gluing paper.
```
