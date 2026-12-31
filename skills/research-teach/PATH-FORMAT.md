# PATH.md Format

`PATH.md` lives at the workspace root. It is the curriculum: the lessons planned from the mission interview, in order, one line each. `teach next` prints the fringe, every untaken line whose `after:` lines are all built (or `floor`), in file order, the first being the default, and the inner fringe, the built non-review lines that no other built non-review line names in `after:`, highest lesson number first. A `Project:` line counts as a review line here, so a built project leaves the lessons it names in the inner fringe. The learner confirms the path before lesson one and may reorder it at any time.

## Template

```md
# Path: {Topic}

1. {The win, as a short title} | terms: {a, b} | after: floor
2. {The win} | terms: {c} | after: 1
3. {The win} | tool: {x} | after: 1, 2
4. Project: {the capability 1 to 3 build} | after: 1, 2, 3
5. Review of 1 to 3 | after: 4
```

## Fields

- The number and title are required. The title is the win in a few words.
- `terms:` names the terms the lesson introduces, at most three.
- `tool:` names the one tool the lesson teaches.
- `after:` lists prerequisite line numbers, or `floor`. Numbers name earlier lines only; a line with no `after:` is ready from the start, as `floor` is. `teach lint` reports `PATH_AFTER_FORWARD` for a value naming a later, missing or own line and `PATH_AFTER_CYCLE` for a loop. `teach path edges` proposes an `after:` value when a built lesson's prose uses a term, or its commands run a tool, that an earlier line introduces or teaches and this line's `after:` does not reach, and when an untaken line's title names one; it skips `Project:` lines, which use every term they integrate; it writes nothing.
- A line is built when `short/` has the page with its number ([SHORT-FORMAT.md](SHORT-FORMAT.md)).

## Rules

- **One new thing per line.** A line with both `terms:` and `tool:` is two lessons.
- **Every "New to me" term appears on a line** before any line that needs it. The Floor is the only other source of allowed terms. `teach lint` warns `WARN_PATH_TERM_UNPLANNED` for a "New to me" term on no line's `terms:`; when no line's `terms:`, `tool:` or title carries the term either, `teach path candidates` prints it as `term "...": no path line covers it` with the matching entries from its pool (the `--topic` or `defaults.topics` topics, plus any mission or path term or tool whose slug, or that slug plus `s`, is a vault topic), or `(no entry)`.
- **A review can be a line too**, named `Review of N to M`. Plan one only when the learner (or, while an author writes a profile, the author) asks for it; a review line already in the path stays, except during the cut of a profile's path (the last rule).
- **Projects close groups.** Plan a `Project:` line only where the learner asks for one. A path the learner confirmed keeps its `Project:` lines; one changes only when the learner asks (`LEARNER-INTERVIEW.md`, the paragraph after item 7). A title starting `Project:` marks one whole task, with `after:` naming at least two lines (`teach lint` reports `PATH_PROJECT_AFTER` otherwise). Later projects integrate more lines, so projects run simple to complex across the mission.
- **Reorder freely; never delete a built line.** A built lesson that no longer fits moves to `parked/` under the same file name and its numbered line stays. Renumbering changes what `after:` means, so run `teach lint` after a reorder.
- **Cut a profile's path after the Floor is known.** Write a profile's path with every term and tool taken as new. After the Floor is known, propose to remove each line all of whose terms the learner showed, or whose tool is under Known tools, and take a shown term out of a line that keeps other terms. A term the learner only recognised does not remove a line that teaches them to do a thing a success line asks for. Ask whether the learner does it, and keep the line if not. Keep a profile’s `Project:` or `Review of N to M` line only when the learner asks for it. Renumber the lines and their `after:` values. An `after:` value that named a removed line takes that line's own `after:` values. Renumber the `Review of N to M` titles. A project that takes in a joined project names the joined task in its title. Join a `Project:` line left with fewer than two lines in `after:` into the next `Project:` line (in one trial, `teach lint` reported `PATH_PROJECT_AFTER` for a project left with one line). Then run `teach lint`. The learner confirms the cut path, with the reason for each removal, in item 7 of `LEARNER-INTERVIEW.md`.
