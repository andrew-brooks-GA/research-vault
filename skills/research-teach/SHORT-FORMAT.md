# The short lesson format

One idea at a time, at most 450 words. SKILL.md and [PROBE-EVIDENCE.md](PROBE-EVIDENCE.md) apply, but for what a page's own blocks show, `teach replay --store` replaces the probe program and `run.sh` (`PLAN.md`'s probe part says so). A page is built and checked by the checks below, then `teach publish`.

Decide the workspace's bookkeeping (path fields, file names, where a page goes) without asking the learner. Confirm a change of the mission or the path with the learner first (LEARNER-INTERVIEW.md); a changed Why, success line, Floor or Background also ends the recorded confirmation. `teach next` counts a page as built, checked or not, so finish the last one first.

## Files

- `assets/`, a real directory: before the first lint, copy `short.css` and `short.js` from the plugin's `skills/research-teach/assets/` if missing. Leave existing entries, links included, alone.
- `short/NNNN-slug.html`: one lesson, numbered as its line in `PATH.md`. Start from a copy of [short-examples/reading.html](short-examples/reading.html) or, where the learner runs commands, [short-examples/hands-on.html](short-examples/hands-on.html); keep its frame, replace all its content.
- `short/index.html`: the course page, which links published lessons. Write none of it: run `teach course <workspace>` before the first lesson and after every change of `MISSION.md` or `PATH.md`. It shows their lines: word them for the learner. Move what a hand-written one says of the mission or path into those files before replacing it.

## The learner's situation

A sentence about the learner (what they have installed, run or want) needs vault evidence, and `MISSION.md` is none. Write a file under `evidence/` with the lines of the mission's Why, success lines and Background, word for word, then only what else the learner said of their situation, one full sentence to a line. Only after the learner's yes (LEARNER-INTERVIEW.md, item 7), capture it:

```bash
capture --type source --title "<the workspace's folder name>: the learner's situation, as said in the interview of <date>" --url "file://<absolute path of MISSION.md>" --content-file <the file> --store-body --ack-data-egress --topics <the workspace's topic> --domain <domain> --summary "Use for sentences in this course's lessons about the learner." --subject-name "<the workspace's folder name> learner" --subject-version <the interview's date>
verify --id <the new id> --method human-spot-check --result confirmed --notes "Stated by the learner in the interview of <date>."
```

Only on that yes run `teach learner <workspace> --confirm`. With no learner present to say it, stop before lesson 1. For an interviewed learner, `teach learner <workspace>` exits 0 before you write lesson 1. Ask for a missing Background; do not guess it. When those lines or the learner's situation change, review the statement: unchanged text keeps its entry, changed text is captured again with that day's date in the title and as the version (`<date>.2` for that day's second).

Cite the statement's id in each step about the learner.

## The page

The page script adds the step labels and the Back, Next, Copy and "done" buttons; write none.

| Step | Holds | Words |
|---|---|---|
| `open` | A real situation from this learner's own work, and what they will be able to do. No time is promised. | 60 |
| `idea`, two to four | One idea. The `<h1>` states it as a sentence, not a topic. At most one new term, marked `<dfn>`. | 75 each |
| `turn` | One prediction about a new case, answered from the ideas alone. Reading page: two to four choices, then a `<details>` with the explanation and one limit of the idea. | 125 |
| `close` | The opening situation, now resolved. A `<details>` of sources: pages the learner can open, not vault ids. No link to another lesson. | 105 |

Lint enforces the limits, not counting `<pre>`, `<figure>`, `<nav>` and, outside the turn, `<details>`.

- A reading page has one picture, in a `<figure>`, built from the learner's own named things (website, payments). An idea step shows it, and the turn again, changed by the case.
- Each step's `data-cite` names the vault entries behind its sentences, separated by spaces. A sources link is the stored source's exact address, no `#part` added.
- Cite what a document says from an excerpt of its stored text: write the passages to a JSON file, an array of quotes, and run `capture --excerpt <source id> --passages <file> --title "<subject> excerpt: <what it covers>"`. `{"quote": "...", "under": "<heading>"}` keeps the heading too.
  - Read the document around each passage. Choose for the sentence and against it: the rule, the paragraphs that limit it, its exceptions, its definitions, and the passage behind every "so" and "because".
  - Cite the excerpt in place of the document and of a note made from it. Step 1 of the `research-claims-gate` skill says when to cite the document too. A step that links the document names its excerpt in its own `data-cite`.
  - When a claims round fails a sentence for want of a passage, name a further excerpt on that step only.
- Say each thing once, definitions too. A new word is a term, marked or not; two that pair (rollout, rollback) take a step each.
- Write nothing about the lesson itself ("in this lesson").
- Do not explain what the learner knows by the Floor, the Background or an earlier lesson.
- A simplification is right when the learner would not say something wrong with it to an expert.

## Hands-on pages

No lab, lab scripts or checker: the learner copies commands and compares.

- `MISSION.md` needs one `Task environment:` bullet under Constraints that says only `Docker`, `Docker on this machine` or `Docker or kind on this machine`. Otherwise build reading pages.
- The opening gives one route, `docker run --rm -it <image> sh` (or `bash`). Say what is needed, and of the shell only what a recorded run shows (replay does not run this command). The close says how to leave the shell.
- Every command is a `<pre class="run">`: one paste. Its output follows straight after, `<pre class="out">`, or it carries `data-silent` and the text says that it prints nothing. An output that differs on every run (an address, a time) is `<pre class="out" data-varies>`, and the text says so.
- Write the page with its commands and no output, and run `teach replay <page>`. Under each block it reports `unrecorded` or `differs`, paste what it printed, escaped for HTML. A line that says an output line "also ended in white space" is not output: type that white space, leave the line out. When every block is `ok` or `varies`, run `teach replay <page> --store` until it exits 0 with `data-cite:`, and again after any change of a command or an output (`teach status` passes a replay that stored nothing). Cite both ids in each step that says what a command does or prints; replace them when they change.
- Your own probe is for what replay does not see: the prompt, leaving and reopening the shell, what is left then, a tool version no block prints. Run it in the shell the opening opens, log the image's id, and capture and verify it (PROBE-EVIDENCE.md). A later lesson with the same opening and image id cites it for these facts.
- The sources say with which tool version the output was recorded; the close cites the run that printed it.
- The learner works in a new empty folder: the first block that writes a file begins `dir=$(mktemp -d) && cd "$dir" &&`, joined to what follows. No command removes a folder.
- One `<details class="reset">` says how to start over: leave the shell, open it again with the opening's command and paste the blocks after it in page order, up to and including that first block. Where a later idea step writes the file again, then also any block between whose result the rest needs, and the last block above where the learner stopped that starts with `cat > <file>`, named so. Your own probe does that once.
- The turn: change something, ask what the next command will print, and put its output and the reason in a `<details>`. Then one task, stated as a result to reach ("Now, without opening the answer:"), no command beside it, its answer in a second `<details>`. An answer that needs an earlier block shows it again in full.

## Checks

After every step and every edit, run `teach status <page>` and do what `next:` says. Beyond that:

1. Lint. A `warning` is advice: act on it, or say in `GATE-LOG.md` why it is mistaken here. `WARN_SHORT_LEARNER` is the exception: `teach publish` refuses the page while its condition is open.
2. Replay. Before the first run, say in one line what it will run.
3. One reader, one round. Dispatch ONE `research-vault:short-reader` agent (Agent tool, `subagent_type: research-vault:short-reader`, no `model`, not a fork) with a prompt that is exactly what `teach reader <page>` prints. Where that is wrong, correct the file it comes from and print again.
   - Record the reply's last line before you touch the page: `teach reader <page> GETS THROUGH` (or `STALLS`). A reply without that line is no verdict: dispatch again.
   - Apply the fixes you take, then run `teach reader <page> FIXED`, also when you changed nothing. You may narrow a fix to what the evidence shows. Leave the commands, outputs, task words, start-over part, picture and sources alone; change one that is itself wrong after `FIXED`.
4. Claims. After a failed round two, a recorded run added for a sentence that stays, and named in its step's `data-cite`, is logged against its finding and decided on merit (`MERIT`).

A fix keeps the word limits and the rules of this file, and makes no sentence false. What does not fit is another lesson: a new line in `PATH.md`.

## Open and hand over

Before the first server start, add `.teach-serve.json` to the workspace's `.gitignore` if missing. Check the state file as SKILL.md section 1 directs. Use the port from a live server's state. If there is no state file or its PID is dead (`kill -0 <pid>` fails), start `teach serve <workspace>` in the background and read the port it prints. If a server needs to start in a sandboxed session, give the learner this start line to run in their terminal with the absolute CLI path written out as in SKILL.md.

`node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" teach serve <workspace>`

The learner starts at `/short/index.html` at the server's printed address. Use the same server for later lessons while it is alive.

For a learner without the plugin, run `teach export <workspace> --out <dir>` and hand over the folder so they can open `index.html` from disk. Choose an absent or empty destination outside the vault and the workspace's `short/` and `assets/`. Export refuses a linked destination or an unresolved separation. It refuses pages whose checks are open or whose current contents must still be published, and `--skip-ungated` leaves those pages out. It also refuses a stale generated course page, unreadable or unservable inputs, name clashes, unknown citation ids, secret findings and pages whose prose mentions `teach serve` or `Claude Code`. Read the reasons it prints and correct them before exporting again.
