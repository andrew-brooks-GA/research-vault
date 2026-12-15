# PATH.md Format

`PATH.md` lives at the workspace root. It is the curriculum: the lessons planned from the mission interview, in order, one line each. `teach next` prints the fringe, every untaken line whose `after:` lines are all built (or `floor`), in file order, the first being the default, and the inner fringe, the built non-review lines that no other built non-review line names in `after:`, highest lesson number first. A `Project:` line counts as a review line here, so a built project leaves the lessons it names in the inner fringe. The learner confirms the path before lesson one and may reorder it at any time.

## Template

```md
# Path: {Topic}

1. {The win, as a short title} | terms: {a, b} | procedures: none | after: floor | serves: 1
2. {The win} | terms: {c} | procedures: none | after: 1
3. {The win} | tool: {x} | procedures: none | after: 1, 2 | serves: 1, 2
4. Project: {the capability 1 to 3 build} | procedures: none | after: 1, 2, 3
5. Review of 1 to 3 | procedures: none | after: 4
```

## Fields

- The number and title are required. The title is the win in a few words.
- `terms:` names the terms the lesson introduces, at most three, matching the lesson's `data-introduces`. The three-term cap is an untested project limit.
- `tool:` names the one tool the lesson teaches, matching the lesson's `data-teaches`.
- `procedures:` is required for each format 2 lesson. List comma-separated stable procedure IDs, or exclusive `none`. IDs match `^[a-z][a-z0-9-]{0,63}$`. Reuse an ID only for the same required actions and success condition; a new combination needs a new ID. Every page `data-procedure` must be listed, and every listed procedure must occur on an activity or worked example. `PATH_PROCEDURES` rejects invalid or repeated IDs and mixed `none`.
- `after:` lists prerequisite line numbers, or `floor`. Numbers name earlier lines only; a line with no `after:` is ready from the start, as `floor` is. `teach lint` reports `PATH_AFTER_FORWARD` for a value naming a later, missing or own line and `PATH_AFTER_CYCLE` for a loop. `teach path edges` proposes an `after:` value when a built lesson's prose uses a term, or its commands run a tool, that an earlier line introduces or teaches and this line's `after:` does not reach, and when an untaken line's title names one; it skips `Project:` lines, which use every term they integrate; it writes nothing.
- `serves:` lists the success lines of `MISSION.md` the lesson serves, by number as `teach next` prints them (counted from 1 in file order), comma-separated. The field is optional on a line, and a path written before it existed reads as it did. Fill it in when planning the path, so that every success line is served by at least one line: a lesson can prove a success line only when its line serves it (`MISSION-FORMAT.md`, Rules). `teach lint` gives two advisory warnings, `WARN_SUCCESS_UNSERVED` for a success line that no path line serves, so a path with no `serves:` field draws it for every success line, and `WARN_PATH_SERVES_UNKNOWN` for a value that names no success line; `teach next` prints the unserved lines on its `unserved:` line.
- Add `lesson:` with the lesson id while drafting. `teach lint` checks the lesson against its line. The line becomes built when the assigned lesson exists in `lessons/`.

## Rules

- **One new thing per line.** A line with both `terms:` and `tool:` is two lessons.
- **Every "New to me" term appears on a line** before any line that needs it. The Floor is the only other source of allowed terms. `teach lint` warns `WARN_PATH_TERM_UNPLANNED` for a "New to me" term on no line's `terms:`; when no line's `terms:`, `tool:` or title carries the term either, `teach path candidates` prints it as `term "...": no path line covers it` with the matching entries from its pool (the `--topic` or `defaults.topics` topics, plus any mission or path term whose slug is a vault topic), or `(no entry)`.
- **Reviews are lines too** when the Constraints section of `MISSION.md` says `Path reviews: yes`: every six or seven lessons, named `Review of N to M`. With `Path reviews: no`, or no valid `Path reviews:` bullet, the path plans no review lines.
- **Projects close groups.** See `SKILL.md` section 2, item 3 for the mission's depth and how to read older values. When the depth calls for tasks or the mission has no recognised depth, end each group of two to five lines that together build one capability with a `Project:` line. When the depth does not call for tasks, plan a `Project:` line only where the learner (or, while an author writes a profile, the author) asks for one. A path the learner confirmed keeps its `Project:` lines; one changes only when the learner asks (`SKILL.md` section 2, the paragraph that closes the interview). A title starting `Project:` marks one whole task, with `after:` naming at least two lines (`teach lint` reports `PATH_PROJECT_AFTER` otherwise). Later projects integrate more lines, so projects run simple to complex across the mission. The lesson index groups lessons under the `Project:` line that closes their group.
- **Reorder freely; never delete a built line.** A built lesson that no longer fits moves to `parked/` and its line keeps `lesson:` with `parked` appended. Renumbering changes what `after:` means, so run `teach lint` after a reorder.
- **Cut a profile's path after the Floor is known.** Write a profile's path with every term and tool taken as new. After the Floor is known, propose to remove each line all of whose terms the learner showed, or whose tool the learner has said they already use, and take a shown term out of a line that keeps other terms. A term the learner only recognised does not remove a line that teaches them to do a thing a success line asks for. That holds for a path planned from scratch too. Ask whether the learner does it, and keep the line if not. Give the reason for each removal, and offer to put a line back. In the workspace's draft `PATH.md`, add or remove `Project:` lines for the resulting depth as part of the cut, including when the profile had no recognised depth or had a different one. A project the profile planned counts as requested only if the learner asks for it. Renumber the lines and their `after:` values. An `after:` value that named a removed line takes that line's own `after:` values. Renumber the `Review of N to M` titles. A project that takes in a joined project names the joined task in its title. Join a `Project:` line left with fewer than two lines in `after:` into the next `Project:` line (in one trial, `teach lint` reported `PATH_PROJECT_AFTER` for a project left with one line). Then run `teach lint` and read the whole cut path back once for confirmation.

A procedure remains new until an active learning record identifies a passed check on it. Tool familiarity, terms, opening answers, reading and completed marks do not prove a procedure. A superseded record supplies no novelty evidence. See `LEARNING-RECORD-FORMAT.md`.

## Course research file

After the course research run's review passes, or fails with the recovery below, write `RESEARCH.md` at the workspace root. Line one is `Synthesis: <entry id>`. A section `## Inventory` has one line for every item the run's synthesis and notes state:

```
- I<n> | <note id> | fact|step|edge|caveat | <the item> | <mark>
```

The second field names the note that states the item; use the synthesis id only when no note states it. Give each item its own I-number. Marks are `line N` for an existing path line that is not a `Review of` line; `out of scope: <an Out of scope bullet, existing or new>`; `held: <term, tool or lesson id>` meaning the learner already has it from the Floor or an earlier lesson; `setup: <tool>`; or `open: <question entry id or short words>`. `here` is not valid in this file. `setup: <tool>` is valid only here, for a tool that is not the topic (installing, an editor or a shell); the lesson needing it supplies its commands as interview item 5 requires. Apply this need test to every item before you mark it `line N`: name the success line that fails without the item. A success line fails without an item when the learner cannot do what the line asks unless the item is taught or told, or when a lesson toward that line fails without it. Mark the item `line N` only when you can name that success line. When you are not sure that the line fails without the item, mark the item out of scope, except an edge case or caveat of work that a success line asks for, which stays on its line. Length is never a reason to leave an item out. Mark an item that no success line needs `out of scope: <bullet>`. An item the learner holds, a setup tool and an open question keep the `held:`, `setup:` and `open:` marks; the test applies to every other item. Word a new bullet as narrowly as the items it marks: it covers no item marked `line N` or `setup:` and no term or tool of a path line. The new bullets join `MISSION.md` with the path read-back (`SKILL.md` section 2). When the learner puts an item back, mark it `line N`, and reword or remove its bullet so that the bullet covers no item marked `line N`. Do not add a path line only to hold items that fit no existing line and no Out of scope bullet; put those items to the learner in the path read-back sentence and ask where they belong.

When `PATH.md` is renumbered or a line is added, edit `RESEARCH.md` in the same change. An item is never deleted; only its mark changes. Every `line N` names an existing non-review line; order lessons to respect dependencies stated by the notes. `teach export` does not carry this file.

Lint reports malformed inventory lines and `here` as `LESSON_INVENTORY_LINE`, and missing or review destinations as `COURSE_RESEARCH_NO_LINE`, always errors on `RESEARCH.md`. Owed items use `RESEARCH` as their origin in lint and `teach next`. Carry an item with the same note id and sentence marked `here` in the receiving lesson's plan; I-numbers need not match. An owed course item is an error on a draft and a warning on a published lesson.

For `RESEARCH.md`, take items from a note’s summary line as well as its body; a statement made only in its summary still gets a line.

When a review fails, keep the items of notes with no finding as for a passed run. Nothing stated only by a failed synthesis line is a fact. A review finding on a synthesis frontmatter title or summary line concerns what that line claims; the subject of the finding is that claim. A fact stated by a note with no finding gets a normal mark even when a failed sentence states it too; only the part of the failed sentence that no note with no finding states becomes an `open:` line. If a later reviewed statement of the same course research contradicts an item of a note with no finding, give that item an `open:` line, not a factual line. The teaching skill makes at most one follow-up run on the failed subjects, with its own review, and adds the items of its notes with no finding. Represent a subject established by the follow-up with its supported item from a note with no finding and a normal mark. Account for unresolved failed statements as open questions, keeping their source ids and subjects so the course reader can match them to the entries. If the follow-up cannot yield a recorded review, keep the clean notes already obtained and leave unresolved subjects open.

Each question entry filed by the first run or the follow-up gets one `open:` line in `RESEARCH.md`, with the question entry’s id as the mark’s value. Use the question entry’s id in the second field too, kind `caveat`, and its question in the item field.

`open: <question entry id or short words>` is valid only in `RESEARCH.md`, never in a lesson plan. Keep the five fields: for an unresolved failed statement, use the source note or synthesis id in the second field, the original kind, and a question about the unresolved subject in the item field. The mark’s nonempty value names a question entry or briefly names the subject; it need not be an entry id unless the line represents a filed question entry. For example:

```
- I9 | summary-id | caveat | Does this limit apply to all versions? | open: version limit
```

An open subject is never owed as a fact: `LESSON_INVENTORY_OWED` does not apply and `teach next` does not list it under owed. Count it apart as “not established” in the path read-back and name the subjects to the learner. The learner declining the initial unprotected run, a host unable to run it, a stop code or no recorded review still means no `RESEARCH.md` and planning as before.
