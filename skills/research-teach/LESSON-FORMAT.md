# Lesson Format

A lesson is one HTML page the learner opens in a browser. It is built from blocks, each marked with a `data-block` attribute, so `teach lint` can check it before the claims gate does. Run `teach lint` after writing a lesson and after every revision.

## Teaching and dependency links

On format 2 pages, mark an item's main teaching element with `data-teaches-item="I4"`; space-separated IDs let one element teach several items, for example `data-teaches-item="I4 I6"`. Only `p`, `li` (including `li[data-step]`) and `figure` may carry it. Mark paragraphs (`p`) or procedure steps (`li[data-step]`) that need items with `data-needs="I4 I6"`. IDs belong to this lesson's `evidence/NNNN/PLAN.md`, under `## Inventory`: the identity is the lesson plus its inventory ID. Lint builds one index in memory from that inventory, the page's links, question `tests` and `role`, and citations; it writes no index file or persistent graph.

These checks are errors only for format 2 pages in `drafts/`; published pages keep their existing checks until rebuilt as drafts. The exception is an unknown item ID, which is an error on every format 2 page. With no Inventory, all declared IDs are unknown and the other item checks do not run.

- `LESSON_ITEM_ELEMENT`: a teaching or need attribute is on an element outside the allowed elements above.
- `LESSON_ITEM_UNKNOWN`: `data-teaches-item` or `data-needs` names an ID absent from this lesson's inventory.
- `LESSON_ITEM_DUPLICATE`: a `here` item has more than one declared teaching element outside closed content.
- `LESSON_ITEM_MISSING`: a `here` item has no declared teaching location outside closed content, subject to the solving-step exception below.
- `LESSON_NEED_BEFORE_TEACHING`: an element needs a `here` item whose first declared teaching location comes later.
- `LESSON_TERM_BEFORE_DEFINITION`: a tracked term introduced by this lesson occurs in prose before the sentence holding its `<dfn>`.
- `LESSON_TEACHING_TARGET`: a retrieval or final question's `tests` target neither carries `data-teaches-item` nor contains an element that does.
- `LESSON_TEACHING_CITE`: a teaching element has no `data-cite` link in itself or its enclosing `data-block`, or one of those cited IDs does not resolve to an entry in the lint context.

Known terms of the Floor and terms introduced in earlier lessons need no new definition. A `<dfn>` in the sentence of first use counts as defined there. Term uses follow lint's prose reading, excluding `<pre>` and `<code>`; sources and followup blocks do not count, while question text, options and feedback do. Teaching inside closed hints, closed solutions, closed model answers or hidden content does not count as a location, except that an inventory `step` solving a task may be in that task lesson's closed solution. This exception does not open a nested hint or model answer. Opening questions may precede their targets and do not need teaching links; review questions name records and are not checked for teaching targets. A debrief may teach an item after the task when no earlier element declares a need for it. Items marked `held: ...`, `line N` or `out of scope: ...` need no location, and may appear in `data-needs`. A resolving citation may be in the teaching element or elsewhere in its enclosing block; stale entries still resolve, as with existing citation lint.

Valid links do not prove valid teaching: authors can omit a link or put it on the wrong element. Readers retain the checks of repeated meaning, evidence support and question meaning, and the depth reader confirms that each declared teaching link matches its inventory item.

## Format 2 page model

Every draft declares `data-lesson-format="2"` on its body. A published page without that declaration retains the format 1 checks and receives one `LESSON_FORMAT_OLD` warning. A draft without it receives `LESSON_FORMAT_REQUIRED`. The format 2 structural findings below are errors on both drafts and published format 2 pages. Publication history enforcement is not yet implemented.

This section defines the format 2 parser, lint, page behavior and workspace persistence. Standalone export, exported state and preserved replay pauses are described below. Widget and export behavior described later in this document applies to format 1 unless stated otherwise.

Install the format 2 bundle with `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" teach assets upgrade <workspace>`, not `cp -n`. It installs `assets/teach-2/lesson.css`, `quiz.js`, `reading.html` and `bundle.json` with SHA-256 hashes. An identical complete bundle is success; a differing or partial bundle is refused. Installation stages the files and renames the complete directory. It leaves pages, legacy assets, brands and learner state unchanged.

```html
<link rel="stylesheet" href="../assets/teach-2/lesson.css">
<body data-lesson-format="2" data-asset-bundle="teach-2" data-lesson="0001-example" data-shape="concept">
<!-- lesson content -->
<script type="module" src="../assets/teach-2/quiz.js"></script>
</body>
```

Load exactly one bundle stylesheet and one quiz runtime. `LESSON_ASSET_VERSION` reports an absent or incompatible bundle declaration, wrong asset paths, duplicate quiz runtimes or an invalid manifest identity. `LESSON_ASSET_HASH` reports changed files or manifest hashes. `LESSON_ASSET_MISSING` reports missing or uncontained bundle files. These are errors for drafts and format 2 pages; published format 1 pages never receive them. Serve reads the workspace bundle at those URLs and never substitutes another widget for a missing file. Published old lessons retain their unversioned URLs and existing serve behavior.

Customize in `brand/` or an additional local stylesheet, not the immutable bundle. The additional stylesheet becomes a gate input in the later gate slice. The widget exports `ASSET_BUNDLE` and CSS defines `--teach-asset-bundle`; the widget compares both with the body declaration before enabling controls. On mismatch it keeps teaching text visible, blocks answers and commands, disables completed controls, and shows “The lesson assets do not match. Answers and completed marks are not being saved.” While teach-2 is unreleased, maintainers regenerate its manifest after intentional edits with `node scripts/teach-bundle.mjs`. A later released asset revision needs a new bundle name.

Declare a shape: `concept`, `tool`, `diagnose`, `task`, or `project`. A review keeps its `NNNN-review-slug.html` filename and declares `data-shape="review"`. Reading is a course kind, not a shape. Reading courses have the same opening, retrieval and final questions; practical activities remain optional.

Order the page as one `h1`, optional `prereq`, `mission`, one step map, segments, `sources`, and `followup`. Frame blocks are unique and outside segments. There is at most one `lab` per page; it may stand inside a segment or before it and is not a frame block. Each other block kind may occur once per segment; it may recur in another segment. `LESSON_BLOCK_REPEATED` reports duplicate local blocks or page-wide frame/lab blocks. `LESSON_BLOCK_ORDER` reports frame, scope and dependency order.

```html
<nav data-step-map aria-label="Step map">
  <ol><li><a href="#s-rule" aria-current="step">Rule</a></li>
  <li><a href="#s-recall">Recall</a></li></ol>
</nav>
<section data-segment id="s-rule">
  <h2>Use the rule</h2>
  <!-- predict, then teaching and actions, then quiz -->
  <p><span data-key-point>The factor stays fixed.</span></p>
</section>
<section data-segment data-retrieval="lesson" id="s-recall">
  <h2>Recall</h2>
  <!-- quiz items with role final; no teaching content -->
</section>
```

The widget renders each question in its segment. Choosing an option immediately retains that option, “Correct” or “Not this one”, and its explanation. Skip leaves no answer or correctness value and does not complete the question; the learner can return to answer it. Opening answers never enter the page grade. The summary says “Answered: N of M”, “Correct: K of N answered”, and “Skipped: S” for non-opening questions, or “No graded answers.” when none is answered. It shows no percentage or pass.

Continue and map links move focus and scroll without hiding any segment. The map marks the current segment and derives completion from every question and step. Wrong answers complete questions; skips do not. A native Completed checkbox can be set or cleared by keyboard. Copy, Run, scrolling and Continue do not set it. Completed is a position mark, not evidence of learning.

The served widget loads `.teach-state/lessons/<lesson-id>.json` before enabling questions and completed marks. Each answer, skip, mark and position change saves immediately through `GET /lesson-state?lesson=<id>` and `POST /lesson-state`. The workspace's random UUID in `.teach-state/course.json` survives moves and server restarts on another address. An explicit state read creates it; publish and export preflight do not. State includes version 2, course, lesson, an integer revision, position, questions and steps. An unanswered question is absent. A skipped entry has only `state: "skipped"` and its revision. A completed mark has its revision, boolean `completed`, and `by: "learner"` or `"check"`; browser writes can claim only `learner`.

Question revisions are SHA-256 of UTF-8 JSON for `["question-v2", id, role, q, options, correct, why, tests-or-null, record-or-null]`. Step revisions hash `["step-v2", id, procedure-ID-or-null, authored-step-HTML, linked-expected-result-HTML, linked-check-definition-digest-or-null]`. Linked task definitions include requirements and checker bytes. A changed question loses its saved answer or skip and displays “This question changed. Answer it again.” A changed step loses its completed mark. A heading change preserves unrelated answers. Missing positions return to the first segment. Segment completion is derived, never stored.

A POST names the lesson, `contentRevision`, last state `revision`, and one `operation` with `kind`, `id` and `entry`. Kinds are `questions`, `steps`, `position`, and `clear-question` for retry. Only current page IDs are accepted. A stale revision returns 409 with current state; the widget reloads and drops queued stale operations. Unreadable or unwritable state returns 500 and keeps stored bytes. The page says “Not saved” and keeps answers in memory. Download answers saves a JSON recovery snapshot; it is not the C.7 results interchange file and cannot be imported with `teach attempt import`.

Finalize attempt writes a new immutable attempt, including partial answers. Retry questions clears active question state; finalizing again creates another attempt without editing history. Format 2 attempts store `format: 2`, answered `question_ids`, `question_revisions`, authored-order `answers`, `roles`, `skipped`, `skipped_revisions`, `skipped_roles`, and graded `total`, `wrong`, `records`, `retrieved` and full non-opening `coverage`. The parallel arrays preserve each selected answer's identity and revision. Opening answers never enter grades or review evidence. Skips and unanswered questions do not count as wrong or as recent retrieval. Partial correct answers do not prove full coverage. Old positional attempts and format 1 imports retain their existing behavior. Exported state and results format version 2 remain deferred.

Print retains unmarked questions and options, actions and expected results, and all teaching text. Correct answers and explanations appear only in the answer appendix after the lesson. Interactive controls and on-screen answer feedback are hidden. Hints, solutions and model answers print only after the question answers in the appendix, under their label and activity name: the hint target ID, the solution’s `data-for` target, or the segment heading for a full task solution or model answer. Their content includes commands and expected results. Other disclosures open for printing and return to their previous state afterwards; hint, solution and model-answer disclosures keep their screen state. The appendix stays hidden on screen. Print uses its own black and dark-grey text and white surfaces for text, code, cards, figures, captions, key-point marks and feedback, regardless of OS-dark, an explicit dark theme or brand tokens. It remains readable with background printing on or off. The page canvas is white through the last page. Headings stay with the first text after them.

Progress marks: guidance, not tested. Outline headings: guidance, not tested. The map uses one `<ol>` with one `<li>` per segment. The list supplies the number; link labels have no leading number. The map links every segment once in document order and marks one current segment with `aria-current="step"` (`LESSON_SEGMENT_MAP`). A segment wrapper is a `section`, not a block. Teaching belongs inside segments (`LESSON_SEGMENT_MISSING`). Each segment has a question or an action with an expected result (`LESSON_SEGMENT_CHECK`). Use exactly one non-empty `h2` per segment, `h3` for its subheadings, and no skipped heading levels (`LESSON_HEADING_OUTLINE`).

Mark at least one short phrase, relation or step in each teaching segment with `data-key-point`, even when it introduces no new term (`LESSON_KEY_POINT_MISSING`). Use the bundle’s single static style in light, dark and print. Do not animate or transition a mark or its ancestors (`LESSON_KEY_POINT_ANIMATED`). Lint inspects inline styles, page style rules and loaded local stylesheets, following imports, including styles under `brand/`. It conservatively flags motion in complex selectors whose effect it cannot exclude; it does not evaluate the browser cascade. Missing or unreadable styles are `LESSON_ASSET_MISSING`. Lint requires at least one mark but imposes no upper count. The P8 design reader judges whether marks are few and well chosen and call-outs compete. Each key-point mark needs an ancestor-or-self id named in `tests` by a retrieval or final question; opening and review questions do not count (`LESSON_KEY_POINT_UNTESTED`). Published format 1 pages receive none of these key-point findings.

A teaching segment has exactly one opening question in `predict` before its content, and retrieval in `quiz` after its content and actions (`LESSON_OPENING_MISSING`, `LESSON_RETRIEVAL_MISSING`). A diagnose opening includes output to interpret. Navigation-only and retrieval-only segments need no opening. The last segment contains final retrieval and introduces no teaching content (`LESSON_FINAL_RETRIEVAL_MISSING`).

The Shapes table's required blocks apply across the lesson, not independently to every segment. Replace its global middle-block order with dependencies: a model precedes the facts that use it; a task precedes its debrief; retrieval follows its target; a worked example precedes an attempt at the same named procedure when that example is present. Whether a procedure requires an example is a later slice. A completion or scaffold command uses `data-worked="<command-id>"` to refer to a command in an earlier example (`LESSON_COMPLETE_NOT_WORKED`).

Question objects retain `q`, `options`, `correct`, `why`, `tests` and `record`, and add `id` and `role`:

```json
{"items":[{"id":"q-open","role":"opening","tests":"t-rule",
"q":"Which operation?","options":["Multiply","Subtract","Addition"],"correct":0,
"why":["Uses a factor.","Changes the rule.","Uses a sum."]}]}
```

Roles are `opening`, `retrieval`, and `final`. Only `predict` holds opening items; `quiz` holds retrieval and final items (`QUIZ_ROLE_INVALID`). Each non-review item names an existing HTML content ID in `tests`, replacing format 1's `fact:N` (`QUIZ_TARGET_INVALID`). Review items name an existing learning record in `record`. Every role, including predict, has three or four non-empty options, a valid correct index, one non-empty explanation per option, and answer-length spread at most 1.6. The minimum of three applies to the combined non-opening items across the lesson, not each quiz block. One data-quiz script belongs in each question block; extras draw `LESSON_QUIZ_SCRIPT_EXTRA`.

Local identities for segments, questions, steps, commands and targets match `^[a-z][a-z0-9-]{0,63}$`. All HTML IDs are unique in the page; an unrelated HTML ID is not subject to the local identity grammar. Question IDs are unique and cannot collide with HTML IDs; the widget uses them as question container IDs. Lint reports `LESSON_ID_INVALID` for invalid or duplicate identities. Preserve IDs when meaning stays the same; do not derive them from positions.

```html
<ol data-procedure="run-fx-v1">
  <li data-step id="st-run">Run the command.
    <span data-expect="st-run">The result is twelve.</span>
    <label><input type="checkbox" data-completed> Completed</label>
  </li>
</ol>
```

Progress marks: guidance, not tested. Every authored step has a stable ID and exactly one initially clear checkbox marked `data-completed`. Never author `checked` (`LESSON_STEP_COMPLETED_MISSING`). Completed marks show position, not learning evidence.

The sections below retain format 1 details where explicitly labelled. Format 2 uses the page model above for block scope, order, questions and identities.

A rebuild happens only on the owner's request. Prepare a format 2 draft with the same lesson ID while keeping the old published page. `teach publish <workspace> <lesson id or number> --rebuild` requires a format 2 draft over a published format 1 page and the current claims and fit gates. It archives the old exact bytes at `archive/lessons/<id>-<sha256>.html`, then atomically renames the draft over the publication. Without `--rebuild`, an existing destination is refused without writes. Lint allows this format pair; every other draft/publication duplicate remains `LESSON_DRAFT_DUPLICATE`. Old positional attempts stay unchanged and are never mapped to new question IDs. Old receipts do not pass changed content. Additional gate enforcement and format history belong to P8.

Format 2 claims units are `segment:<id>/<block>`, `segment:<id>/fact:<n>` (paragraphs counted from zero), `question:<id>`, `frame:<block>`, and `rest`. Each question hashes its complete parsed object, including role and target. Qualified identities are included in the hashes. Block wrappers, headings, question order and outside content remain covered; question-block prose has its own segment block unit. Image and script units remain, and checked activities include requirements and checker dependencies. Format 1 unit names and hashes are unchanged.

## Format 2 steps and commands

One action per step: guidance, not tested. Expected output: guidance, not tested. Pasteable commands: guidance, not tested.

One step holds one action. Writing a file and running it are two steps. Every item of a numbered procedure, in every block and segment, is `li[data-step]` with a stable ID and one initially clear Completed checkbox. Use an `ol` for three or more actions. This includes examples, tasks, scaffolds, solutions, hints, reference and setup content.

Every command the learner may type is `code[data-command]` with an ID and `aria-describedby`. Its separate, non-empty result follows it in the same step or worked-example action. The result's `data-expect` names the command ID; `aria-describedby` includes the result ID. A non-command action uses `data-expect="<step-id>"`. Another action, including running a check, needs its own step; do not put it inside the result.

```html
<ol data-procedure="run-fx-v1"><li data-step id="st-run">
Run the command.
<pre><code id="c-run" data-command aria-describedby="e-run">fxctl run 7</code></pre>
<pre id="e-run" data-expect="c-run">42</pre>
<label><input type="checkbox" data-completed> Completed</label>
</li></ol>
```

Inline commands use the same attributes. A command with a blank uses `data-command="incomplete"`; completion and scaffold commands also name the earlier example command in `data-worked`. A silent command states “No output” in its result, followed by the observable effect where relevant.

Classify displayed code: `code[data-command]` for commands, `pre[data-output]` or an element with `data-expect` for output, `pre[data-code]` for source or data, and `pre[data-transcript]` for a verbatim transcript. A transcript may retain its `$ ` prompts. Prompts never identify format 2 commands.

One element may contain one multiline command, including a continuation or here-document. Preserve meaningful newlines and indentation; do not indent command text merely to indent HTML. Copy selects the decoded command text only. Run uses the same text with the terminal's newline transport conversion. Neither selects results, prompts or labels. Incomplete commands have neither control. Copy works in a static export, with text selection when clipboard access fails; an offline copy has no Run service. Closed solutions and hints receive Copy when opened.

Lint reports `LESSON_COMMAND_MARKUP` for unclassified displayed code, invalid command markup or unmarked blanks; `LESSON_COMMAND_EXPECT` for a missing, empty, misplaced or disagreeing result pair; `LESSON_STEP_PROMPT` for a prompt in a command; `LESSON_STEP_NO_EXPECT` for a step without a non-empty result; `LESSON_STEP_OVERLOADED` for multiple visible actions; and `LESSON_PROCEDURE_LIST` for missing numbered-step markup or three marked actions outside a numbered list. These are errors for format 2 pages and drafts. Published format 1 pages keep their existing findings. Lint sees marked actions and some sentence patterns; the design reader judges actions in prose, meaningful results, and long flags.

Generated export instructions use the same markup and are validated before any file is written. Prerequisite checks, start, shell, verify, stop, reset and permission/environment setup have stable command IDs and linked results. Required user values are incomplete. Format 2 task reset/check commands use the portable copy. Root executable entries in the task export manifest identify stand-ins; generated instructions reuse a marked authored invocation beginning with its relative executable name and its linked expected result. Missing command/result markup refuses export.

## Files and ids

- Lessons: `lessons/NNNN-slug.html`, next number after the highest present. The id is the file name without `.html` (`0001-what-fx-returns`). The slug starts with a letter, so the id does not begin with the `YYYY-MM-DD-` prefix of a vault id; do not embed a date in the slug.
- Review lessons: `lessons/NNNN-review-slug.html`, numbered in the same sequence.
- Reference docs: `reference/<slug>.html`.
- The body declares the terms the lesson introduces: `data-introduces="Envoy,data plane"`, at most three, each defined in a `<dfn>` element where it is first explained. The three-term cap is an untested project limit. See Terms.
- The body declares the lesson's shape: `<body data-lesson="<id>" data-shape="tool">`, with a value from the Shapes table. A format 1 lesson with no `data-shape` is a `concept` lesson with the block list it had before shapes.
- The body may declare the tools the lesson teaches: `<body data-lesson="<id>" data-teaches="istioctl">` (comma-separated). A later lesson may then run that tool; see Commands and tools.
- A published format 1 page keeps the shared components with `<link rel="stylesheet" href="../assets/lesson.css">` in the head and `<script type="module" src="../assets/quiz.js"></script>` before `</body>`, and the body carries the lesson id: `<body data-lesson="<id>">`, where `data-lesson` equals the file name without `.html`. The widget takes the id from the served path `/lessons/<id>.html` first and falls back to `data-lesson`.
- Links the lint resolves: `../GLOSSARY.md#<heading-slug>`, `<id>.html` for another lesson (`../lessons/<id>.html` from a reference doc), `../reference/<slug>.html` for a reference doc. A link to any of these that does not exist is a finding.

## Blocks

Short one-topic paragraphs: guidance, not tested. Expected output: guidance, not tested. One action per step: guidance, not tested.

In format 1, each block is an element with a unique `data-block="<name>"`, normally a `<section>`; a repeated name in a lesson or reference page is an error, `LESSON_BLOCK_REPEATED`. Order them as the lesson's shape lists them (Shapes): `LESSON_BLOCK_ORDER` reports a shaped lesson whose middle blocks are not in the order of its row there; an optional block has no stated place and is not compared, and a review lesson and a lesson with no `data-shape` are not checked. Keeping teaching text open is the owner's rule. Content is in the open: a `<details>` without `open`, or an element with the `hidden` attribute, in a lesson or reference page is `LESSON_CONTENT_CLOSED`, except a `task` or `project` lesson's `<details data-solution>`, a `<details data-hint="<id>">` whose id is a requirement id of the lesson's `requirements.json`, and a `<details data-answer>` inside a `connect` block, the prompt's model answer (Shapes). `LESSON_BLOCK_ORDER`, `LESSON_CONTENT_CLOSED` and `LESSON_STEP_PROMPT` (Commands and tools) are violations in `drafts/` and warnings on a published page. Each block carries `aria-label` equal to the label the stylesheet shows above it (the label column below), so a screen reader gets the structure the labels show.

| Block | Label | Required for | Holds |
|---|---|---|---|
| `prereq` | before you start | optional in a lesson or review | Links to earlier lessons and glossary anchors |
| `mission` | why this lesson | lesson, review | One sentence tying the win to `MISSION.md`; in a `concept`, `tool` or `diagnose` lesson one stating the idea, what is true about the subject, in terms allowed before this lesson's `data-introduces` and without naming the new term; then in a shaped lesson one naming the activity ("you will complete the command yourself"). Review and `project` lessons carry no idea sentence. |
| `predict` | first look | diagnose | One `<pre>` output and a `data-quiz` with one item, asked before the explanation |
| `model` | the model | concept, tool, diagnose, task | The mental model: a bridge from a Floor term, at least one `<figure>` diagram, and how the parts relate, with at least one citation anchor in the block (a `source` or `note`, since a model is what the docs say) |
| `fact` | the facts | concept, diagnose | What the evidence established, by the probe or by the passages the plan lists, one cited claim per `<p>`, two to five `<p>` of one or two sentences each, every `<p>` ending in a citation anchor. Beside an `example` block it is the summary read first; the example is the walkthrough of the same run, so the fact block does not retell it and the model block does not narrate it |
| `example` | worked example | tool; task when the path line carries `tool:` or `terms:` and is not a `Project:` line | The probe's input and verbatim output, cited to its `snippet` and `experiment` |
| `quiz` | check yourself | concept, diagnose, review | The quiz data block (below) |
| `complete` | do it yourself | tool | The example's command with one part withheld: one `<pre>` command with `<mark aria-label="withheld">____</mark>` over that part, then one `<pre>` expected output |
| `scaffold` | do it yourself | the mission's first project (not lint-checked) | A completion task in the `complete` form over the reference solution |
| `step` | do it yourself | tool, project | One real-world action and its observable result, with the command to run when the action is one; a step with a command also states its expected result, and what a mismatch means, in prose beside the command; a step with no command states its expected result, and what a mismatch means, in prose, never in a `<pre>` |
| `task` | your task | task | Without a lab, name `./reset N` as the first command to run from the course folder and tell the learner to run it again to start over. With a lab, place its section before its first use (Labs), and open the task instructions by telling the learner to start the lab with **Run** in the lab box on the live lesson. Tell the learner to select **Reset** and then **Run** to start over (Labs). State each result in the words of its `requirements.json` entry. Give one closed `<details data-hint="<id>"><summary>…</summary>…</details>` per requirement and one closed `<details data-solution><summary>…</summary>…</details>`. Tell the learner to run `./check N` from the course folder, and say in one sentence, cited to the experiment, what the check prints for the learner: `ok` for each result that holds, and `FAIL` with a diagnosis and a hint when hints are enabled. Write it for the learner; do not report how the check was tested ("fails on a fresh setup", "passes after the reference solution"). Where the page names `./reset N`, say in a clause what it does for the learner, such as that it creates or empties the task's folder; the page never sends the learner to a path under `evidence/`. Numbered steps are an `<ol>` in the block, each `<li>` one action and its expected result in an element marked `data-expect` (Checked task). No output is shown before the task, except in the `example` block of a lesson whose path line carries `tool:` or `terms:` and is not a `Project:` line (Shapes). A command the learner types is inline `<code>`; mark it `<code data-command>` and the served page puts a Copy button after it. With a lab that pins `verify`, also name **Check my work** on the live lesson (Labs). |
| `debrief` | what you saw | task | Explain what the learner saw in the task, with citations. Keep the block short: only what the current task or explanation does not need may go on a later path line when the block has no room for it. |
| `connect` | say it back | optional in a concept lesson | The terminal prompt, opening with exactly `Type your answer to Claude Code in the terminal, in a few sentences:`: say how the new term relates to two terms you already hold; the prompt names the terms and nothing of how they relate, and a closed `<details data-answer>` after it, inside the block, holds a model answer with a citation |
| `sources` | sources | lesson, review, reference | The vault ids cited, with one marked `(recommended read)`; source anchors carry `href` (Citation anchors) |
| `followup` | follow up | lesson, review | Exactly the sentence `You can ask Claude follow-up questions in the terminal where this course runs.`, after one sentence stating the win practised |
| `note` | reference | reference | The rendered vault note body, with `data-cite` on the block element |

A format 1 lesson with no `data-shape` needs `mission`, `model`, `fact`, `example`, `quiz`, `step`, `sources` and `followup`. A missing required block is `LESSON_SHAPE_BLOCK_MISSING`; a repeated name is `LESSON_BLOCK_REPEATED`. In a published format 1 reading course (`SKILL.md` section 2, item 3), `quiz`, `predict`, `connect`, `complete`, `step` and `task` are optional, and the legacy format permits leaving them out, whatever the tables and rules of this file ask for those blocks, and has no activity sentence in its `mission` block.

In `step`, state the command exactly as the experiment's Result quotes it, so the claims gate can match it. A checked task's `./reset N` and `./check N` lines are the two exceptions (Checked task). When the step names the probe's path, keep that path in the captured snippet.

One action per step: guidance, not tested. Where any instructional block has three or more actions, they are a numbered list with one action in each item. The numbered steps of a `task` block follow the step rules of Checked task.

Outline headings: guidance, not tested. A `model`, `fact` or `debrief` block may hold `<h3>` headings as siblings of its paragraphs, each a short label for the paragraphs under it. A heading is optional and hides nothing: every paragraph stays in the open and in its order, and no paragraph is cut or shortened to make room for one. A heading is prose: the term rule reads it (`LESSON_TERM_NOT_INTRODUCED`) and the claims gate reads it, so it names what the paragraphs under it say and states nothing they do not.

A step whose commands need a folder names the workspace folder once, in prose. The shell of `teach serve --terminal` starts there, unless the learner's login profile changes folder, and `teach check` runs a checked task's `check.sh` from there. The step tells the learner to change to the workspace folder before the first command that needs it, in whatever terminal the learner uses. A step that needs another folder says to change to it from the workspace folder. `teach export` refuses a page with a sentence that says `in the terminal`, `in your terminal`, `teach serve` or `Claude Code`, in any case, outside `<pre>`, `<code>` and the page's last sources block (SKILL.md section 5). This sentence holds none of those phrases: "Before the first command that needs this folder, change to it."

## Shapes

A lesson declares its shape with `data-shape` on the `<body>`. The frame is the same on every page: `prereq` (optional), `mission`, the shape's middle, `sources`, `followup`. Only the middle varies, and `bin/lib/lesson.ts` reads it from one table, `SHAPES`. The order and retrieval column below describe format 1; format 2 uses the segment and question rules above:

| Shape | The win | Middle blocks, in order | The retrieval it must contain |
|---|---|---|---|
| `concept` | a term set and the model behind it | `model`, `fact`, `quiz`; `connect`, `example` and `step` optional | a quiz whose wrong options are nameable misreadings; a `connect` prompt may end the middle |
| `tool` | one tool: what it is, one command, how to read its output | `model`, `example`, `complete`, `step`; `quiz` optional | `complete`, the worked command with one part withheld, then the unaided `step` |
| `diagnose` | reading output and deciding what it means | `predict`, `model`, `fact`, `quiz`; `step` optional | `predict`, one question on the output before the explanation; quiz lures are the misreadings |
| `project` | a whole task that needs several earlier lessons at once | `scaffold` on the mission's first project, then `step` | the task itself; `step` is the check that proves the goal, a command and its expected output or the answer or artefact the learner shows, and the learner's run is the attempt |
| `task` | reaching a result the workspace can check | `model`, `task`, `debrief`; `example` before `task` when the path line carries `tool:` or `terms:` and is not a `Project:` line | Do the task and check the result. |

The idea sentence in `mission` is the page's lead: what the reader can say the page teaches after the mission block, distinct from the win (what they can do afterwards) and the activity (what they do on the page).

Format 1 review lessons keep their own list (Review lessons) and ignore `data-shape`. Format 2 reviews declare `review` and use segments.

- A `data-shape` outside the table is `LESSON_SHAPE_UNKNOWN`.
- A `tool` lesson requires `data-teaches` and a `task` lesson may carry it. `LESSON_SHAPE_MISMATCH` reports a missing tool declaration or a declaration on any other explicit shape.
- In format 1 `complete`, the command with the withheld part filled must be a command the `example` block ran (a `$ ` line there); the lint reads the mark as any text. A `complete` block whose command does not match, or that has no `<pre>` holding the mark, is `LESSON_COMPLETE_NOT_WORKED`. A `complete` block with no output `<pre>` after its command `<pre>` draws the advisory `WARN_COMPLETE_NO_OUTPUT`, a warning because some commands print nothing.
- `predict` holds a `<pre>` output and a `<script type="application/json" data-quiz>` with exactly one item; anything else is `LESSON_PREDICT_INVALID`. The item's question, options and whys are prose for the term rule (Terms), so they use only terms allowed before this lesson's `data-introduces`. The widget merges the item into the lesson's one attempt as item 0, before the quiz items: one answers list, one POST, one score on `/progress`.
- `connect` is optional: a `concept` lesson may end its middle with one, and it still requires its quiz. It is a prompt answered in the terminal, not a quiz item: the skill judges the answer in conversation, against the plan's Fact, and records an understanding record when it holds. In the open the block states the prompt and nothing else: no "it holds if" sentence and no restatement of the relation, since the learner constructing the link is the point. After the prompt, inside the block, a closed `<details data-answer><summary>…</summary>…</details>` holds a model answer with a citation anchor, so a learner with nobody to judge the answer can compare their own with it after writing it. The model answer states nothing the lesson's open blocks do not state. `LESSON_CONTENT_CLOSED` exempts that element inside a `connect` block and nowhere else, and `teach lint` warns `WARN_CONNECT_NO_ANSWER`, an advisory, for a `connect` block with no closed `<details data-answer>`. No proof level depends on a `connect` prompt (`MISSION-FORMAT.md`, Rules). The block opens with the sentence `Type your answer to Claude Code in the terminal, in a few sentences:` (`CONNECT_LEAD` in `bin/lib/lesson-format.ts`); `teach lint` warns `WARN_CONNECT_LEAD` when its text opens otherwise. `teach export` replaces that sentence with `Write your answer down, or send it to your instructor, in a few sentences:` and the `followup` sentence with `You can ask your instructor follow-up questions.`, and refuses a page whose text still says `in the terminal`, `in your terminal`, `teach serve` or `Claude Code` (a `mention` line), so a lesson meant for an exported copy keeps both fixed sentences as written.
- Show a worked example before the first attempt at every procedure new to the learner, in every shape and course kind, including projects and practical steps in concept and diagnose lessons. Novelty is established only by an active learning record identifying a passed check on the same procedure. Neither `tool:` nor `terms:` decides novelty. The example uses another object and demonstrates the actions and results without giving the task's answer. Mark the example and activity with `data-procedure="<id>"`, declared on the lesson's path line. Provide a visible `<a data-skip-example href="#t-attempt">Skip the worked example</a>` before or within each example. For an example with `data-procedure`, target the block that starts the first attempt at that procedure (for a task, the `task` block, with an `id`); the skip may pass over teaching between them. With no later attempt, or no `data-procedure`, target an element after the example. Skip moves focus and scroll, hides nothing and sets no completed mark. `LESSON_PROCEDURE_UNKNOWN`, `LESSON_EXAMPLE_MISSING`, `LESSON_EXAMPLE_ORDER` and `LESSON_EXAMPLE_SKIP` are errors for drafts and format 2 pages; published format 1 pages keep their behavior. The fit rubric uses `example-first` with a generated `Required procedures:` line and has no `task-first` line.
- In a `task` lesson, keep the `model` block short and explain the results in `debrief`. That bounds the block and not the lesson: what the lesson must teach still appears before its use or in `debrief` for results; only what the current task or explanation does not need may go on a later path line. `LESSON_TASK_COMMAND` reports a visible `<pre>` in `model`, `task` or `lab`, with an exception for diagrams inside a `<figure>` in `model`. A `<pre>` concealed by closed `<details>` or by a `hidden` element is outside this rule. `LESSON_TASK_ORDER` reports a `debrief` before `task`. `WARN_LAB_AFTER_USE` warns when a lab follows an instruction to start/use it, a link to its box, or a runnable command that may need it; readers judge the actual dependency. A lab after `task` and before `debrief` remains valid when no earlier step uses it. `LESSON_TASK_SOLUTION` reports a missing, repeated or open solution, or an open or repeated hint for a requirement id.
- A `project` lesson's `mission` states the goal as the mission criterion it serves and the observable result that proves it; `prereq` names the lessons it assumes and nothing else; `step` is the check that proves the goal: a command and its output, stated exactly as the reference run's Result quotes it, or the answer or artefact the learner shows, stated in prose; `sources` links the reference solution's snippet, when there is one, instead of printing it. `scaffold` belongs on the mission's first project; a later project carries one only when its plan says why. The learner's run is the attempt, recorded with `teach attempt add --lesson <id> --result pass|fail`, except on a checked task, where `./check N` records it (SKILL.md section 6).

### Checked task

Every `task` lesson is a checked task. A `project` lesson can also be a checked task. For both, `evidence/NNNN/` holds `setup.sh`, `check.sh` and `solution.sh` (SKILL.md section 3) and `requirements.json`, the list of what the check asserts. `mission` states the task as the goal and every requirement `ok` as the observable result.

`requirements.json` has this form:

```json
{ "version": 1, "checkerVersion": 2, "timeout": 60,
  "requirements": [
    { "id": "svc-port", "text": "The Service web listens on port 8080.",
      "records": ["0003-service-ports"], "read": "0007-services.html" } ] }
```

- `version` is 1. `timeout` is optional: whole seconds from 1 to 600, 60 when absent. It stops a check that hangs. It is not a limit on the learner.
- `requirements` holds one or more. An `id` matches `^[a-z][a-z0-9-]{0,39}$`, is unique and is not `all`, which `teach attempt add --answered all` uses for every id. `text` and `read` are strings of 1 to 300 characters with no control, line-separator or bidi character. `read` is the name of a file in `lessons/` or `reference/`, or a vault entry's id. `records` is a list of learning-record ids, each in `learning-records/`, and may be empty. No other key is allowed at either level.

New requirements documents declare `checkerVersion: 2`; the document's `version` stays 1. `check.sh` prints one result per assessed requirement: `ok <id>` or `FAIL <id>: {"diagnosis":"Expected 42; found 13.","hint":"Multiply by six."}`. The failure object has exactly those two string fields. Diagnosis must contain non-whitespace text; hint may be empty. Neither decoded field may contain a control character, line separator or bidi control (`LAB_TEXT_BAD_RE`), including through JSON escapes. LF and CRLF are accepted.

Exit 0 requires `ok` for every requirement. Exit 1 requires at least one failure; omitted requirements are `not reached`. Other exit codes are checker problems. Unknown or repeated IDs, malformed JSON, missing or extra fields, empty diagnosis and malformed lines starting with a result keyword are `CHECKER_OUTPUT_INVALID`; other log lines may be ignored. A malformed run writes no attempt, passed-procedure record or completed mark. Protocol 2 errors do not append raw checker stderr.

The legacy `FAIL <id>: <hint>` remains a hint, never a diagnosis. Published format 1 lessons retain their execution and reporting. An old checker receives `TASK_CHECK_DIAGNOSIS` as a warning there and as an error in a draft. Format 2 execution rejects old failure output. Lint never executes a checker.

Store captured wrong-work runs in `evidence/NNNN/checker-failures.json`:

```json
{"checkerSha256":"<SHA-256 of check.sh bytes>","runs":[{"code":1,"stdout":"FAIL result: {\"diagnosis\":\"Expected 42; found 13.\",\"hint\":\"Multiply by six.\"}\n"}]}
```

The common `checkerSha256` binds every stored output to those checker bytes. For every requirement, capture at least one run that fails it with a diagnosis. All runs must parse under protocol 2. Missing, incomplete, malformed or stale captures give `TASK_CHECK_DIAGNOSIS` (error for every draft and format 2 page with a checker; warning for published format 1). The design reader judges whether the diagnosis names a mismatch and the hint suggests a repair.

To produce a capture, prepare wrong work, then run `evidence/NNNN/check.sh > evidence/NNNN/failure.stdout` from the course root and immediately run `check_status=$?` (no output); the expected exit is 1. Hash the checker with `sha256sum evidence/NNNN/check.sh`. Use Node's `JSON.stringify` to encode the captured stdout and exit code into the file above; repeat for wrong work reaching each requirement. For example, after saving the exit code in `check_status`, run:

```sh
node --input-type=module - "$check_status" <<'JS'
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
const folder = 'evidence/0001/';
const file = folder + 'checker-failures.json';
const checkerSha256 = createHash('sha256').update(readFileSync(folder + 'check.sh')).digest('hex');
const doc = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { checkerSha256, runs: [] };
if (doc.checkerSha256 !== checkerSha256) throw new Error('Checker changed; recapture all failures.');
doc.runs.push({ code: Number(process.argv[2]), stdout: readFileSync(folder + 'failure.stdout', 'utf8') });
writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
JS
```

Set `folder` to the lesson's evidence folder. This command writes the capture file and normally prints nothing. Capture scripts and their expected outcomes in `run.sh`; no probe command is added.

The learner runs the check as `./check N`, N the lesson number with or without leading zeros. `./check` is the workspace's wrapper for `teach check` (SKILL.md section 1). It attempts to write `check: evidence/NNNN/check.sh` on standard error before starting the checker from the workspace root, including with `--dry-run`, `--hints` and for each task at `--certify`; if the announcement cannot be written, the checker still runs. `--dry-run` still runs the checker but records no attempt; see [SECURITY.md](../../SECURITY.md#local-writers) for the workspace-script limit. It prints one line for each requirement on standard output, in the order of the file:

- `ok <id>: <text>`
- `FAIL <id>: <text>`, then `  diagnosis: <diagnosis>` for every protocol 2 failure, then non-empty `  hint: <hint>` when the `Hints:` bullet of `MISSION.md` is `always` (the default) or `--hints` is given, then `  read: <read>`
- `not reached <id>: <text>`

`--no-hints` hides the hint; diagnosis still prints, including when certification holds hints back. A certification run that prohibits hints prints no hint-request line. With `Hints: on request`, no `--hints` and one failure or more, the last line is `hints: ./check --hints N`. No count and no fraction is printed. It exits 0 when every requirement is `ok`, and 1 otherwise. On a checker or task problem it prints `teach check: NNNN: <why>` on standard error and exits 2. For a problem after the start is announced, that line follows the `check:` line. A refused certification state file (also under `--dry-run`, which still reads the run state) or attempt destination exits 2 with `error: <path>: <reason>` on standard error. The `check:` announcement appears only if execution reaches the checker start and the announcement write succeeds. A problem is a missing `evidence/NNNN/` folder, an exit code other than 0 and 1, a checker that cannot start, a line that starts with `ok` or `FAIL` and an id in neither form (above), exit 0 without `ok` for every id, exit 1 with no `FAIL` line, an id the file does not hold or printed twice, a hint with a control, line-separator or bidi character, a run past the timeout or stopped by SIGINT, SIGTERM or SIGHUP, more than 1 MiB of output, or a `requirements.json` that is missing or invalid. With `--dry-run` it needs no lesson file; without it, N must also name one `lessons/NNNN-*.html`.

The learner creates or empties the task's folder with `./reset N`, N as for `./check`. `./reset` is the workspace's wrapper for `teach reset` (SKILL.md section 1), which runs the task's `evidence/NNNN/setup.sh` from the workspace root, prints what the script prints and exits with its exit code. Before it starts the script it makes the checks `./check --start` makes of a task; on a problem it prints `teach reset: NNNN: <why>` on standard error and exits 2. A lesson names `./reset N` and says in a clause what it does; it does not tell the learner to run a file under `evidence/`.

The numbered steps of a `task` block are an `<ol>` in the block. Format 2 uses the linked command and result rules above. The step rules of both formats are guidance, not tested. The legacy markup below describes published format 1 pages:

- Each `<li>` holds one action in one sentence: one command to run or one thing to do. Writing a file and running it are separate actions.
- After the action, the same `<li>` holds the expected result in an element marked `data-expect`, such as `<span data-expect>You see an empty folder teach-NNNN.</span>`: what the learner sees when the step worked. Give a check command its own action and result.
- Explanation does not go inside a step. It goes in a paragraph below the list, or in the worked example.

`teach lint` reads each `<li>` of an `<ol>` in the `task` block, outside the closed hints and solution. `LESSON_STEP_OVERLOADED` reports an item that holds more than one sentence or more than one `<code data-command>`, its `data-expect` element left out. The sentence rule: with the contents of every `<code>` element left out, a `.`, `?` or `!` followed by whitespace and a capital letter starts a second sentence. A second sentence that starts with a small letter, a digit or a `<code>` element is not counted, so the rule misses some overloaded steps and does not report an abbreviation such as `e.g.` in the middle of a sentence. `LESSON_STEP_NO_EXPECT` reports an item with no element marked `data-expect`. Both are violations in `drafts/` and warnings on a published lesson.

For a published format 1 `project` lesson, `step` holds the task statement in prose, with every requirement's `text` word for word, then two bare `<pre>` lines, `./reset N` and `./check N`, with no prompt and no output line. These two lines are the exceptions to stating a command exactly as the experiment's Result quotes it (Blocks): the Result quotes `evidence/NNNN/setup.sh` and `./check --dry-run --hints N`, the forms `run.sh` runs. The step carries no output line because every non-empty, non-comment `<pre>` line in `step` is a command (Commands and tools); `./check` and `./reset` are not read as tools. Then, in prose, the step says the check prints one line for each requirement, and says in one sentence, cited to the experiment, what the check prints for the learner, without reporting how the check was tested. `sources` lists the snippet (the reference solution) and the experiment.

When the fit rubric requires hints, it counts the closed hints inside the `task` block of a `task` lesson. In a checked project, hints can follow the `step` block and the rubric counts them across the page.

`teach lint` applies the checked-task rules to every `task` lesson and to a `project` lesson when one of the four files exists or a `step` line starts with `./check `. `LESSON_TASK_INCOMPLETE` reports each missing file, each missing requirement text, a missing `./check N` instruction, or a missing experiment citation in `sources`. It looks in `step` for a project (`step does not hold the text of requirement <id>`) and in `task` for a task lesson. It reports `TASK_REQUIREMENTS_INVALID` on `evidence/NNNN/requirements.json` once for each problem of the file, for each `records` id with no learning record, and for each `read` that names no file of `lessons/` or `reference/` and no vault entry.

Three safety rules bound the scripts; the first and third are plan rules, stated in the plan, not lint findings.

1. Everything `setup.sh` and `solution.sh` create, change or delete lives inside the scope named `teach-NNNN`, in the environment the `Task environment:` bullet of `MISSION.md` names. That bullet decides what the learner runs: a checked task's `setup.sh` and `solution.sh` and any learner lab file. The lab-tooling rule of the skill decides the author's probes: the `run.sh` and the probe programs that are not a checked task's scripts.
2. `check.sh` changes nothing. A `kubectl`, `docker` or `kind` verb comes from a read-only allowlist (judgment, this format's reading of each tool): kubectl `get`, `describe`, `wait`, `logs`, `top`, `events`, `explain`, `diff`, `version`, `api-resources`, `api-versions`, `cluster-info`, `auth can-i`, `config view`, `config current-context`, `config get-contexts`, `rollout status`, `rollout history`, `kustomize`; docker `ps`, `inspect`, `logs`, `images`, `version`, `info`, `port`, `top`, `diff`, `stats`, `network ls`, `network inspect`, `volume ls`, `volume inspect`; kind `get`, `version`. No command's first word is `rm`, `mv`, `cp`, `tee`, `sed`, `mkdir`, `touch`, `chmod` or `chown`. Outside quoted strings, no `>` or `>>` redirects to a file: a redirect to a file descriptor (`>&2`) or to `/dev/null` is the exception. `teach lint` reports the advisory `WARN_TASK_CHECK_MUTATES`, `check.sh line N: <word>`, once for each `check.sh` line breaking one of these lists: an author reminder when the skill writes `check.sh`, not an enforcement. It reads quoted strings as empty, splits the line at each `|`, `||`, `&&` or `;` with or without spaces around it, and reads each segment's first word, after `VAR=` tokens and `sudo`, `timeout` with its flags and duration, `time`, `if`, `!`, `then`, `do` and `else`, and a tool's verb after its flags and the values of `-n`, `--namespace`, `--context`, `--kubeconfig`, `--host`, `-o` and `--output`. It does not see `$(...)`, `[[ a > b ]]`, a heredoc or any script invoked from the checker.
3. A check may wait, with a bound: a wait is a bounded poll of a read-only query, never a change.

Judgment, not measured: for a Kubernetes environment, `run.sh` sets a read-only credential (a ServiceAccount with only read verbs) in the environment of its `./check` lines, so a checker that mutates fails in the validation run rather than passing the lists. `teach check` gives the checker the environment it was started with, so the learner's `./check N` runs with the learner's own credential.

## Labs

Follow the [lab script contract](LAB-CONTRACT.md) when writing lab scripts.

A lesson may carry one lab section, optional in any shape: an element whose `data-block` is `lab`, normally a `<section>`, with `aria-label="lab"` and `data-lab="<id>"`. It holds `<data class="lab-pin" value="<pin>"></data>` and a sentence or two on what the lab builds. Place the lab section before the first step or block that uses the lab (a step that says to start the lab, or the first command that needs it), and in a format 2 lesson inside the segment that holds that step or before it; cite the experiment there. Keep the captured output in the experiment. Other shapes also show at least one `<pre>` of output from the author's run, cited to the experiment whose log holds that run.

The id names an entry of the workspace's `labs/labs.json`, which holds exactly `"version": 1` and `labs`, a map from id to entry; a workspace with no `labs/labs.json` has no labs.

- An id matches `^[a-z][a-z0-9-]{0,39}$`.
- An entry has exactly `cost` (1 to 200 characters, none of them a control, line-separator or bidi character), `timeout` (whole seconds, 1 to 7200), `up` and `down`, and may have `env` (distinct names matching `^[A-Z_][A-Z0-9_]*$`), `checks` (at most 10, each exactly `script`, `sha256` and a `message` held to the rule of `cost`), `verify` and `shell`. `up`, `down` and `shell` are each exactly `{ "script", "sha256" }`. Format 1 `verify` retains that shape. A format 2 `verify` also has `"checkerVersion": 2` and `"requirements": "evidence/NNNN/requirements.json"`; a generic lab may name its own contained requirements file under `labs/`, `evidence/` or `lessons/files/`.
- A script path matches `^[A-Za-z0-9._/-]+$`, has no empty segment and none starting with `.`, and starts with `labs/`, `evidence/` or `lessons/files/`. That root must resolve inside the workspace, and the script inside its root, as a regular file that is not a symlink. `sha256` is the file's SHA-256 in 64 lowercase hex characters.

The lab's pin, the value the section stores, is the SHA-256 hex of `JSON.stringify([id, entry])`, the entry's keys in the order `cost`, `timeout`, `env`, `checks`, `up`, `down`, `verify`, `shell`, so it changes when any of them changes. The author writes the hashes and the pin by hand, from the values `teach lint` prints.

**Run** starts the lab. For a `task` lesson, the last step of `up` runs the task's `setup.sh`, so the task starts fresh. To start the task over, select **Reset** on the page and then **Run**. With the lab still running, you can also run `./reset N` from the course folder. The task's `setup.sh`, which it runs, removes any scope left from an earlier run before creating a new one.

A `task` lesson's lab names an executable `labs/verify-NNNN.sh` as `verify` and pins it like the other lab scripts. Use the lesson number in place of `N` in the wrapper below. **Check my work** runs the workspace checker. Format 2 uses machine output; the lab runner parses it before reporting a pass, then prints the same diagnosis/hint/read lines. Exit 0 without valid results is not a pass. Format 1 retains its existing wrapper and attempt reporting.

```bash
#!/usr/bin/env bash
cd "$(dirname "$0")/.." && exec ./check --machine N
```

`--machine` emits protocol 2 results and writes no attempt. It cannot be combined with hint options or certification modes. Do not feed learner-formatted output into the parser. Capture each verify failure in `evidence/NNNN/verify-failures.json`, using the same layout as `checker-failures.json` but hashing the verify script. `LAB_VERIFY_DIAGNOSIS` requires the metadata, valid requirements and current captures in drafts and format 2 pages. Redaction and output limits still apply. The teach-2 lab box shows diagnosis in its visible output.

The lesson page's terminal uses the optional `shell` script to enter a started lab. Step commands get Run in the lab and Copy in the learner's own shell. A served lesson opened without the terminal has a Copy button on each `<pre>` of its `step` block and after each `<code data-command>` of its `task` block; beside the terminal a command shows one button, never two. `complete` and `scaffold` commands have none, a printed page has none, and a copy written by `teach export` has none.

For a lab that uses the Docker baseline, copy [up.sh](baseline/docker/up.sh) and [down.sh](baseline/docker/down.sh) into `labs/<lab id>/` as executable files. Set the lab id to the folder name. Ask the builder whether to use an image already on the computer or always get the newest. Use `local` unless the builder chooses `latest`. The learner's own `image-choice.local` file beside the scripts overrides the lesson's choice. With the network setting `none`, neither choice pulls an image. Add `image-choice.local`, `lab-images.local`, and the temporary `.start.lock` folder to the lesson workspace's `.gitignore` and leave them out of `labs.json`. If a start ends without removing its lock, delete the stale `.start.lock` folder before restarting. If the workspace has moved, both scripts print the commands to remove the old lab. The start script refuses shared folders when the Docker context does not use a local socket. Edit only the settings block and the prepare step in `up.sh`, and copy `down.sh` unchanged. Name the copies as the lab's `up` and `down` in `labs/labs.json`. List every secret name in the lab's `env` there so the page's runner passes it. The runner requires each secret value to be one line of at least eight characters. Set the lab's `timeout` in `labs/labs.json` to at least the pull limit for each distinct image plus the prepare limit for each container plus two minutes. For more than two containers, add one minute for each further container. For example, three containers sharing one image with a 600-second pull limit and a 60-second prepare limit need at least 960 seconds. If the runner's limit comes first, the scripts end when signaled. The start script stops any containers it started and removes the start lock. The runner allows up to 7200 seconds.

Use the Docker baseline's stand-in for a tool that runs in the lab when the learner's files stay in the course folder on their own machine, which is the default for a course where the learner writes files, so the learner uses their own editor and the lesson teaches no editor inside the lab. Copy [tool.sh](baseline/docker/tool.sh) to the workspace root as an executable file named after the tool (`./odin`, `./go`), and set the tool, the lab id, the container role and the folder inside the container in its settings block. The learner runs `./<tool>` from inside the course folder with the tool's own arguments. It sends each folder the command line names, or the folder of a file it names, into the running lab container, runs the real tool there from the matching folder with the same arguments, and passes the output and exit code through. It refuses a path outside the workspace and says how to start the lab when it is not running, with exit code 1 in both cases. The page says in one sentence that `./<tool>` is the course's stand-in, which runs the real tool in the lab on the folder named. `teach lint` reads `./<tool>` as the taught tool, so declare the tool's name in `data-teaches` or under `## Known tools` as for any tool. The stand-in is not an entry of `labs/labs.json` and has no pin: the learner runs it from their own shell, like `./check`, and the page's runner never does. Commit it with the workspace. The kind and Lima baselines have no stand-in.

For a lab that needs a Kubernetes cluster, copy kind's [up.sh](baseline/kind/up.sh), [down.sh](baseline/kind/down.sh) and [shell.sh](baseline/kind/shell.sh) into the lab folder as executable files and pin all three. Add `kubeconfig.local` to the workspace's `.gitignore` and leave it out of `labs.json`.

`teach serve` adds to a served lesson, after the section's opening tag, when `labs/labs.json` is valid and names the id: a `<p class="lab-cost">` with the cost line, then a closed `<details class="lab-scripts">` whose summary is “What the Run, Check my work and Reset buttons run on this computer” (without “Check my work” for a lab with no `verify`) and which holds one `<pre>` each for the `up` path, the `verify` path when there is one, and the `down` path. The server adds this markup when it sends the page, so it is not lesson content and `LESSON_CONTENT_CLOSED` does not apply to it. Under `teach serve --labs`, on a request without the lab cookie, it adds after them `<p class="lab-open">To run this lab from the page, open the lab address teach serve printed when it started.</p>`. On a request with the cookie, the opening tag gains `data-lab-live`, and `data-lab-verify` when the lab has `verify`, in place of that line, and quiz.js appends to the section Run, Stop and Reset buttons, a Check my work button when the tag has `data-lab-verify`, a line that names the action whose output is shown (Run, Reset or Check my work), a status line (`role="status"`), an output `<pre>` for Check my work and a `<details>` with the summary “Show the full output” for Run and Reset. Run runs the lab's checks and then `up`, Reset runs `down`, Check my work runs `verify`, and Stop stops a running Run or Check my work. The status line reads “Starting the lab.”, “Resetting the lab.” or “Checking your work.” while the action runs, and one plain line when it ends: “The lab is running.” or “The lab did not start (exit N).” for Run, “The lab is removed. Select Run to start a fresh one.” or “The lab was not removed (exit N).” for Reset, and “Your work passed the check.” or “Your work did not pass the check (exit N).” for Check my work, with the server's reason in the brackets. What Check my work prints is shown in full under the status line. What Run and Reset print is under the `<details>`, which is closed when the action worked and open when it did not; the reply's lines are written into the output as text (`${CLAUDE_PLUGIN_ROOT}/docs/REFERENCE.md`, `teach serve`). An exported copy shows the cost line and any captured output, tells the reader to read the scripts and run them from the folder that holds index.html, and shows `chmod +x` for a script that lost its executable bit. It names any required environment variables, shows the checks under “Before you start”, and gives commands to start, open a shell or check your work when provided, and stop. An exported format 1 task lesson directs the learner to run `./check N` in the original workspace.

`teach lint` reads `labs/labs.json` and the scripts it names, and runs none of them:

- `LAB_MANIFEST_INVALID` (`labs/labs.json`): one per problem with the manifest, the path and symlink rules included.
- `LAB_SCRIPT_NOT_RUNNABLE` (`labs/labs.json`): a script without the owner executable bit, or whose first two bytes are not `#!`.
- `LAB_HASH_MISMATCH` (`labs/labs.json`): `<path> changed: read the change, then copy sha256 <actual> into labs.json`, or `<path> cannot be read`.
- `LAB_UNKNOWN` (the lesson): `lab section has no data-lab`, or `data-lab <id> is not in labs/labs.json`.
- `LAB_PIN_STALE` (the lesson): `lab section has no lab-pin element; the lab's pin is <pin>`, or `the stored pin is <old>; the lab's pin is <new>`.
- `LAB_SECTION_DUPLICATE` (the lesson): more than one opening tag whose `data-block` is `lab`, or one inside an HTML comment, since the server reads only the first, even inside a comment, while the claims gate hashes every occurrence.
- `LAB_OUTPUT_MISSING` (the lesson): no `experiment` entry cited in the lab section, or no `<pre>` in the section of a lesson with a shape other than `task`.
- `LAB_VERIFY_MISSING` (the lesson): a `project` or `task` lesson whose lab has no `verify`.

`LAB_UNKNOWN`, `LAB_PIN_STALE` and `LAB_VERIFY_MISSING` are checked only while the manifest is valid.

## Secret checks

Use `data-example-secret` on an element in a lesson or reference page whose text contains a made-up token, such as `<code data-example-secret>…</code>`. The check accepts matching example text throughout the course, including in parsed replays. A private-key example must include its body through the END line, and the text comparison ignores carriage returns. The cast scanner checks token shapes in parsed replays, including replays inlined by export. The raw file check still looks for declared lab `env` values, even inside marked examples.

- `LESSON_SECRET` (file and line) reports a token kind or a declared environment name.
- `WARN_SECRET_FILE_TOO_LARGE` reports a file over 8 MiB that the secret check skipped.
- `WARN_SECRET_FILE_UNREADABLE` reports an input the secret check could not read.

## Replays

For format 2 pages and every draft, add `data-cast-pauses` to each replay:

```html
<div data-cast="../assets/example.cast"
     data-cast-pauses='[{"id":"pause-run","at":2.4,"action":"Run the example"}]'></div>
<pre data-transcript>Captured output</pre>
```

`LESSON_CAST_PAUSES` requires a non-empty JSON array. Pause IDs use `^[a-z][a-z0-9-]{0,63}$` and are unique across the page, including HTML IDs, question IDs and other replays. Each pause has a non-empty action label. Times are finite positive seconds, strictly increasing and no later than the recording end (v2 absolute event times; v3 cumulative event intervals). The last pause marks the last logical action. Review must judge whether the marks cover the actions. This finding does not apply to published format 1 pages.

The teach-2 adapter starts paused on every load. The pinned player stops at each mark, including at changed playback speeds. Select **Continue** to resume. Seeking leaves playback paused. The transcript remains visible. Print shows the transcript and the action labels, with player controls hidden. Pause export is a separate slice.

Format 2 lab actions append an entry containing the action label, status and full output. Later actions never clear or collapse earlier entries. Results stay beside their actions. The course index puts project headings one level below **Lessons**, including when a README supplies the course title.

A replay plays a recorded terminal session (an asciicast v2 or v3 file) in the lesson, normally in the `example` block, with its transcript beside it. It is an empty element, normally a `<div>`, whose `data-cast` names the cast under the workspace's `assets/` by a relative path, followed after whitespace only by the transcript in a `<pre>`:

```
<div data-cast="../assets/fxctl.cast"></div>
<pre>$ fxctl run 7
42
</pre>
```

For a worked example, the `example` block of the plugin's fixture lesson `test/fixtures/teach/lessons/0004-tool-fxctl.html` replays `test/fixtures/teach/assets/fxctl.cast`, and the `<pre>` after it is that cast's transcript.

`teach cast transcript <file>` prints the cast's output events as text for that `<pre>`: CSI, OSC and charset escape sequences removed, CRLF a line break, other C0 control characters but tab and line feed, and DEL, dropped, and `&`, `<`, `>` and `"` escaped. Before a cast is kept, `teach cast check <file> [--needle <value>]...` scans it (`${CLAUDE_PLUGIN_ROOT}/docs/REFERENCE.md`, `teach`).

The transcript is always in the page; the player is added beside it only when the lesson loads it. The repo ships no player. The author downloads the two assets of the asciinema-player v3.18.0 release on GitHub (`https://github.com/asciinema/asciinema-player/releases/tag/v3.18.0`) into the workspace's `assets/`, checks their SHA-256 against these values, which `bin/lib/cast.ts` pins in `PLAYER_FILES`, and loads them in the lesson's `<head>`:

| File | SHA-256 |
|---|---|
| `asciinema-player.min.js` | `752c9b528b664f5b16f27c68ba22fc7973d1d6063a1c3e4795a4c8015943acf6` |
| `asciinema-player.css` | `981fe7bc6042048b2a373b6da297f747e324e90a8b6264e833e3a92cec22dfb9` |

```
<link rel="stylesheet" href="../assets/asciinema-player.css">
<script src="../assets/asciinema-player.min.js"></script>
```

quiz.js then starts a player in each element that has `data-cast`; without the files, the page shows the transcript only. `teach serve` returns the cast and the player files when they resolve inside the workspace's own `assets/` folder. A `data-cast` path with a backslash is reported missing. `teach export` copies them, and gives each such element naming a cast under `assets/` that `teach serve` returns a `data-cast-text` attribute holding the cast's text, which quiz.js hands the player in place of the path, since headless Chrome 157 refused a `file://` page's fetch of the cast file. In headless Chrome 157 the player mounted and played the cast on a lesson `teach serve` returned and on an exported lesson opened from `file://`. With the player files absent, each showed the transcript only. Safari and Firefox were not opened.

`teach lint` reads each element that has `data-cast` and the player files:

- `LESSON_CAST_MISSING` (the lesson): `data-cast` names no file under `assets/` that `teach serve` returns.
- `LESSON_CAST_INVALID` (the lesson): the file is not an asciicast v2 or v3 file.
- `LESSON_CAST_SECRET` (the lesson): the cast matches an unmarked token shape of `TOKEN_SHAPES` in `bin/lib/secrets.ts`. The line names the kind and the event, or the header, never the value; record the session again with the value masked. The kinds are `aws-access-key` (`AKIA` or `ASIA` and 16 more), `github-token` (`ghp_`, `gho_`, `ghu_`, `ghs_` or `ghr_` and 36 or more, or `github_pat_` and 22 or more), `slack-token` (`xoxa-`, `xoxb-`, `xoxp-`, `xoxo-`, `xoxr-` or `xoxs-` and 10 or more), `jwt` (two `eyJ` segments and a third) or `private-key` (a `-----BEGIN ... PRIVATE KEY-----` line).
- `LESSON_CAST_TRANSCRIPT_MISSING` (the lesson): the element is not followed, after whitespace only, by a `<pre>`.
- `LESSON_CAST_PLAYER_HASH` (`assets/<file>`): `assets/asciinema-player.min.js` or `assets/asciinema-player.css` exists and its SHA-256 is not the pinned value.

## Terms

A lesson uses only terms the learner already has. The workspace tracks every term under `## Floor` / `### New to me` in `MISSION.md` plus every lesson's `data-introduces`. For a lesson, the allowed terms are the Floor's `### Known terms` plus the `data-introduces` of this and every earlier lesson. `teach lint` reports `LESSON_TERM_NOT_INTRODUCED` when a tracked term appears in the lesson's prose (every block but `sources` and `followup`, with `<pre>` output excluded and the `predict` and `quiz` items included) before it is allowed. A lesson introduces at most three terms (`LESSON_INTRODUCES_TOO_MANY`), each in a `<dfn>` (`LESSON_DFN_MISSING`). The three-term cap is an untested project limit. There is no word cap: the cap is on new ideas. A cap moves content and never removes it. What does not fit in a lesson and is safe later goes to a path line, which the path requires (`PATH-FORMAT.md`), and the plan's inventory marks it `line N` (Plan before probe). A reference doc is not a destination for content a lesson's notes state.

When output or a quoted message on the page shows a term that `PATH.md` saves for a later lesson, introduce it briefly in this lesson: add it to `data-introduces`, put a `<dfn>` where it is first explained, and explain it in one plain sentence. Move the term from the later path line's `terms:` to this lesson's `terms:` so the later lesson no longer counts it as new. Do not talk around the word. Keep the three-term cap and the other term rules.

## The model block

`model` comes before `fact`. It opens with a bridge from something in the Floor ("an Ingress split into three objects with three owners"), draws the parts in a `<figure>` (inline SVG, with a `<figcaption>`), and says, in a paragraph or two you would say aloud at a whiteboard, how they relate and why each exists. Citations go at the end of the block, not on every paragraph; at least one must be a `source` or `note`, or `teach lint` warns `WARN_MODEL_LAB_ONLY`. A model with no figure is `LESSON_MODEL_NO_FIGURE` unless the block carries `data-no-figure` and `PLAN.md` says why.

One figure per idea. Parts the prose uses separately get their own small figure; parts the learner must compare stay in one figure. Put each figure with the paragraph it illustrates in a pair, the figure first, `<div class="pair"><figure>…</figure><p>…</p></div>`, which the stylesheet floats right on a wide screen so the paragraph wraps around it, and stacks above the paragraph on a narrow one (a pair with the paragraph first is `WARN_PAIR_FIGURE_LAST`: the float wraps only what follows it). A pair may hold several paragraphs after its figure, one topic each, keeping every sentence. Short one-topic paragraphs: guidance, not tested. A figure outside a pair spans the block.

Draw every figure to these rules. `teach lint` warns on each one it can see; the warnings are advisory.

- The `<svg>` carries `viewBox` and no `width` or `height` attribute (`WARN_FIGURE_FIXED_SIZE`): the stylesheet sizes the figure to its column, and a figure narrower than its minimum width scrolls sideways instead of shrinking.
- The viewBox is at most 440 units wide (`WARN_FIGURE_VIEWBOX_WIDE`), so one unit draws at about one pixel at the figure's minimum width.
- Every label is at least 14 units (`WARN_FIGURE_LABEL_SMALL`). The lint reads the nearest `font-size` attribute on the `<text>` or an ancestor; a size set only by `style` or a class is unknown and warns.
- A label names a part; the paragraph beside the figure explains it. A label is at most 40 characters, counting its `<tspan>`s (`WARN_FIGURE_LABEL_LONG`), and fits the shape it sits in: a label whose estimated width (characters times font size times 0.5, placed by `text-anchor`) passes the edge of the `<rect>` holding it, or the viewBox with no such rect, is `WARN_FIGURE_TEXT_OVERFLOW`; widen the box, shorten the label or break the line.
- Every `fill` and `stroke` is `currentColor`, `none` or `var(--muted)` (`WARN_FIGURE_COLOR`), so the figure follows the theme and keeps its contrast.
- Every `<text>` has a `fill`, on itself or on an ancestor inside its `<svg>` (`WARN_FIGURE_TEXT_NO_FILL`, one warning per figure); use `currentColor`.
- The `<svg>` carries `role="img"` and its own `aria-label` describing what it shows (`WARN_FIGURE_NO_ALT`).

## Screenshots

A screenshot is evidence: it goes in a `fact` or `example` block, never `model`, with one image to a `<figure>` and a `<figcaption>`. The `alt` describes what is visible, and the captured page text that supports the caption goes in the cited experiment. `teach lint` reports `LESSON_IMG_NO_ALT` for an `<img>` with an empty or missing `alt`, `LESSON_IMG_NO_CAPTION` for one with no `<figcaption>` in its `<figure>` (or in no `<figure>`), and `LESSON_IMG_MISSING` for a `src` that `teach serve` would not return as a file under `lessons/`, `reference/` or `assets/`: a relative `src` resolves from the lesson file's directory, a leading `/` from the workspace root, the path is percent-decoded, and a backslash in the path, a path segment starting with `.` or an undecodable path is reported missing. The file must resolve inside the workspace's own folder from which it is served, under the [path-check limits](../../SECURITY.md#threat-model-in-one-line). It warns `WARN_IMG_UNCITED` for an `<img>` in a block with no `data-cite`, and for one in no block.

## Prose

`fact` comes before `example` in source order and `lesson.css` spans both from 1100px, so the two are stacked at every width and "below" and "above" between them hold.

`teach lint` warns `WARN_LESSON_TIME_WORD` on a paragraph, in any block but `sources` and in a reference doc's `note`, that says `currently`, `recently`, `nowadays`, `at the moment`, `as of now` or `as of today` outside `<pre>` and `<code>`: the page's currency is the vault's `last_verified`, not a word in the prose. The fix is a version or date taken from the cited entry; for a reference doc it lands in the vault note, which is then re-rendered. Advisory, since a quoted source sentence may hold the word.

## The path

`PATH.md` (see `PATH-FORMAT.md`) plans the lessons. A built lesson's line carries `lesson: <id>`; `teach lint` reports `LESSON_PATH_MISMATCH` when that lesson's `data-introduces` or `data-teaches` differs from the line's `terms:` and `tool:`.

## Commands and tools

Pasteable commands: guidance, not tested. Expected output: guidance, not tested.

Format 2 reads explicit command elements in every block, including hints and solutions, and never infers tools from output or transcripts. A lesson runs only tools the learner already has. `teach lint` reads every command the lesson runs and reports `LESSON_TOOL_NOT_INTRODUCED` for a tool that is neither listed under `## Known tools` in `MISSION.md` nor declared by `data-teaches` on this or an earlier lesson. A tool is the first word of a command, or of each `|`, `&&` or `;` segment, after any `VAR=value` prefixes. The workspace's `./check` and `./reset` wrappers are not tools.

A command the learner needs only to get around, of a tool that is not the lesson's subject (moving into a folder, listing it), is given. Name the tool in `data-gives` on `<body>`, comma-separated like `data-teaches`, show the command ready to copy, and say in at most a clause what it is for. The page does not explain the tool or its options, and no one asks the learner about it. `teach lint` reports no `LESSON_TOOL_NOT_INTRODUCED` for a tool named in `data-gives`.

- In format 1 `example`, a command is a `<pre>` line starting with `$ `; the lines after it are its output. Put one command and its output in each `<pre>`, with a one-sentence `<p>` before it saying what to look at. An `example` `<pre>` whose non-empty lines are all `$ ` commands draws the advisory `WARN_EXAMPLE_NO_OUTPUT`, a warning because some commands print nothing.
- In format 1 `step`, every non-empty, non-comment `<pre>` line is a command, so a step with no command keeps its expected result out of `<pre>`, or its first words are read as tools. A step command carries no prompt: a line starting with `$ ` is `LESSON_STEP_PROMPT`, and the tool rule reads the rest of the line.
- A lesson that introduces a tool declares it with `data-teaches` and spends its win on that tool (what it is, one command, how to read the output). The next lesson may use it as evidence.
- Where a tool has a long form of a flag, a command the learner types uses it.
- A `task` block uses one name for the workspace folder: the course folder.
- With no `## Known tools` section the rule cannot run and `teach lint` warns `WARN_MISSION_KNOWN_TOOLS_MISSING`.

## Citation anchors

A claim is cited with `<a data-cite="<vault id>">[n]</a>`, placed at the end of the paragraph that makes the claim, where `n` is the position of that id in the `sources` list, counting from 1. `teach lint` reports `LESSON_CITE_NUMBER` when an authored `[n]` does not match. `teach serve` numbers every citation the same way and links it to its source; opened from disk, the page shows the same `[n]`, muted, with no link. Every `<p>` in `fact` needs at least one. The id must resolve to a vault entry; a stale entry still resolves, because freshness is the claims gate's job.

In the `sources` block, an anchor whose vault entry is a `source` with a `source_url` also carries `href="<that URL>"`, so the learner can open it from the lesson. The recommended read is such a source: put `href="<source_url>"` on its anchor so the learner can open it. The lint does not check URL hrefs. Anchors in `fact` and `example` keep `data-cite` only.

## Quiz data

The `quiz` block holds one `<script type="application/json" data-quiz>` element:

```json
{ "items": [
  { "q": "Question text", "options": ["first", "second", "third"], "correct": 0,
    "why": ["Why first is right.", "Why second is wrong.", "Why third is wrong."] }
] }
```

- A format 1 quiz has at least 3 items. Format 2 counts the combined non-opening items.
- Each item has 3 non-empty options by default; 4 are allowed.
- Each wrong option is an answer a learner with a nameable misreading would give, and its `why` names that misreading. No lint checks this; it is the author's rule, beside the hygiene rules here.
- `correct` is an index into `options` in authored order. The widget shuffles options when it renders, so never arrange positions by hand.
- `why` holds one non-empty string per option, in the same order; the learner sees it after clicking that option.
- Answer length spread, the longest option divided by the shortest, is at most 1.6. Pad the short options; a correct option is never shortened below what its note states.
- No formatting tells: format every option alike.
- In format 1, an item may name what it tests: `"tests": "fact:N"`, the Nth `<p>` of the lesson's `fact` block, counted from 0 as the claims gate numbers that block's units (`fact:0` is the first paragraph). The widget and the attempt reader ignore the key. `teach lint` gives two advisory warnings: `WARN_QUIZ_TESTS_MISSING` names the items with no `tests` in a lesson whose declared shape requires a quiz (`concept`, `diagnose`), and `WARN_QUIZ_TESTS_UNKNOWN` reports a `tests` value that is not `fact:N` for a paragraph the fact block has, in any lesson. A review item names a `record` and no `tests`; a reading-course lesson with no quiz has nothing to name. Adding the key changes the item's unit for the claims gate.
- An item meant to test applying uses an object the page did not show: another input, file or case than the ones in the lesson's blocks, answered with the idea the page taught. No lint checks this; it is the author's rule, and the lesson reader checks it. For `teach lint` any quiz counts as an activity for the proof level `apply` (`MISSION-FORMAT.md`, Rules); a `complete` block does not, because its command is one the example ran.

`teach lint` reports `LESSON_QUIZ_SCRIPT_EXTRA` when a page has more than one `script[data-quiz]` in the `quiz` block, more than one in the `predict` block, or any outside both blocks when either block is present.

Lessons are opened through `teach serve`: a module script loaded from a `file://` page fails on CORS, as MDN's modules guide says, so by that guide quiz.js, a module script, would not load from a `file://` page, and a workspace lesson opened from disk would show no quiz widget. A copy written by `teach export` is the exception: its lessons load quiz.js as `<script defer src="../assets/quiz.js">`, a classic script, and in headless Chrome 157 such a lesson opened from `file://` rendered its quiz, saved the attempt in the browser and showed `Saved in this browser.` after the score, where a served page whose origin is refused shows "Tell me your score in the terminal." Served, the widget posts the answers after the last item and shows `recorded <id>: <score>/<total>`. It posts only when the page origin matches `http://127.0.0.1:<port>`; otherwise, or when the POST fails or returns an error, it shows the score and "Tell me your score in the terminal."; record it with `teach attempt add --lesson <id> --answers <comma list>` (the `predict` answer first when the lesson has one).

Each item is a `role="group"` labelled by its question. A clicked option shows `Correct` or `Not this one` before its text, so colour is not the only signal; the `why` line (`.quiz-why`) and the score line (`.quiz-result`) are `role="status"`; after an answer the item's options are `aria-disabled`, not `disabled`, so they stay reachable from the keyboard.

On a served page the answers of an unfinished quiz are kept in the browser's `sessionStorage` under `research-vault-quiz:<lesson id>` and shown again after a reload; finishing the quiz removes them, and a server started again on a new port does not see them. The navigation bar of a served lesson shows `Latest attempt: <score> on <date>` once the lesson has a recorded attempt, and the served index shows `latest: <score> on <date>` beside the lesson's link; a lesson with no recorded attempt shows neither, and an exported copy shows neither.

## Review lessons

A review lesson is retrieval practice for records already written. Blocks: `mission`, `quiz`, `sources`, `followup` (`prereq` optional). Draw items from two or three learning records once the workspace has at least two, and from the one record before that, interleaved, and give every item `"record": "<learning-record id>"`. The record must exist. A wrong answer on an item is a corrected-misconception candidate for that record.

## Reference docs

A reference doc renders one vault note. The note body goes in `<div data-block="note" data-cite="<vault note id>">`, then a `sources` block. Store no freshness date in the page. The vault derives the note's `last_verified` from its verifications, and the vault schema lists `last_verified` under `derived_forbidden` (`schema/frontmatter.schema.json`); a stale note surfaces through the session brief and `check`.

## Plan before probe

Before any probe or draft, write `evidence/NNNN/PLAN.md` for lesson NNNN, in seven parts:

1. The win, one sentence. The first line names the mission criterion it serves.
2. The fact to teach.
3. The claims, one per line, each the sentence the probe must support.
4. The probe: what to run and what output would support each claim, or `none: document claims` and, per claim, the entry and the passage that supports it. When the probe needs an environment, this part names where it comes from: the repo's lab tooling, an environment an earlier lesson built, or another environment with an `own environment: <reason>` line. When the binding has a `lab` block, `teach lint` reports the advisory `WARN_LAB_BYPASSED`, `line N: <string>; the binding's lab is <first docs path>`, once for each `.sh` file under the workspace's `labs/`, `evidence/` and `lessons/` trees that holds no non-comment, non-`echo` line containing a `uses` string and whose first non-comment line containing a `bypass` string, quoted strings read as empty, is line N. An `own environment: <reason>` line at the start of a line anywhere in `evidence/NNNN/PLAN.md` silences it for the files under `evidence/NNNN/` and `lessons/files/NNNN-`. It reads each line as written: a `bypass` string inside quotes is not seen, an unquoted `$(...)` and a heredoc body line are read like any other line, and a script a script calls is seen only when it is itself a `.sh` file under those three trees.
5. The step: the real-world action and its observable result.
6. Elements, under an `## Elements` heading: the parts the learner must hold at once to understand this win, one per line, each marked `held` (a Floor term, an earlier lesson's term or tool, a learning record) or `new`. A lesson adds one `new` structure. The one-new-structure rule is an untested project limit.
7. The inventory, under an `## Inventory` heading: one line for each fact, step, edge case and caveat that the note and synthesis entries the lesson cites state about the lesson's topic, read from the entries' bodies.

   ```text
   - I<n> | <note id> | fact|step|edge|caveat | <the item, in one sentence> | <mark>
   ```

   The mark is one of four, and it holds no `|`:

   - `here`: the lesson states the item.
   - `line N`: a later path line states it. N is a line of `PATH.md` that exists. Only an item assessed `safe later` may use this mark: the current task and explanation do not need it before that line.
   - `held: <term, tool or lesson id>`: the learner already has it, from the Floor or an earlier lesson, and the lesson links to it.
   - `out of scope: <the bullet of the mission's Out of scope list>`.

   An item is never dropped from the inventory to make a page pass: it is marked. The plan of the lesson built for line N copies each line marked `line N`, with the same note id and the same sentence, and marks it `here`. A review lesson has no plan and no inventory.

Write the probe, or choose the passages, against the claim lines. The `fact` block states only claims the plan lists. When a probe contradicts a claim line, or the claims gate narrows one, never edit the line: append a `## Revisions` section naming the line, the result or finding, and the replacement claim. For a lesson NNNN that has a `fact` block or declares `data-shape` (not a review lesson), an `evidence/NNNN/` folder with no `PLAN.md` is a lint finding. The `fact` block states claims about `new` elements; a `held` element gets a link to the lesson that taught it instead of a restatement. A lesson that declares `data-shape` needs the Elements part in its plan (`LESSON_PLAN_NO_ELEMENTS`). A plan for a lesson with no `data-shape` predates the part and is not checked for it.

`teach lint` reads the inventory of a lesson that declares `data-shape`. Each finding is an error on a draft and a warning on a published lesson, so a lesson published before the part existed only warns:

- `LESSON_PLAN_NO_INVENTORY`: the plan has no `## Inventory` heading.
- `LESSON_INVENTORY_LINE`: a list line under the heading is not of the form above. It has fewer than five fields, an id that is not `I<n>`, a kind or a mark outside those named, or an id an earlier line has. The finding quotes the line.
- `LESSON_INVENTORY_NO_LINE`: a mark `line N` where `PATH.md` has no line N.
- `LESSON_INVENTORY_OWED`: an item some plan marks `line N`, when line N's lesson exists, as a draft or published, and its plan's inventory holds no `here` line with the same note id and sentence. It is reported on line N's lesson, the one that owes the item. It is an error when either lesson is a draft, except that it is a warning when line N's lesson is published and its plan has no Inventory part, because it was published before the part existed. Between two published lessons it is a warning.

Lint judges a `held:` or `out of scope:` mark by its form only. `teach next` prints one `owed:` line for each path line that is marked for items no lesson carries yet, `owed: line N: <NNNN> I<n> <the item>; ...`, or `owed: none`. `teach depth <workspace> <lesson id or number>` prints what the depth reader is given: the page, the plan, the vault, the entries of type note or synthesis that the page cites and every inventory source entry, each with its actual type and file (or an explicit unresolved-source message), and the mission's Out of scope bullets. The depth reader (`agents/depth-reader.md`) compares the page with those entries and the inventory, and says for each `here` item whether it is Open, Weakened, Hidden or Missing. Each `line N` item gets a Deferred assessment: `safe later`, `needed here` or `cannot judge`. `VERDICT: COMPLETE` requires every deferral to be `safe later`; any `needed here` or `cannot judge` gives `VERDICT: INCOMPLETE`. For `needed here`, put the item before its use or move the task that needs it. For `cannot judge`, supply the missing evidence and judge again. Lint tracks the destination and carried inventory; it does not judge prerequisite meaning.

### Course inventory inputs

When the workspace has `RESEARCH.md`, start the lesson inventory with its items marked for this lesson's path line, plus what the lesson's own sources add. Carry each with the same second field and sentence, marked `here`, and its own I-number. `setup: <tool>` is allowed only in `RESEARCH.md`, never in a lesson plan; the lesson that needs such a tool supplies its commands. `open: <question entry id or short words>` is allowed only in `RESEARCH.md`, never in a lesson plan: it marks an open question whose subject is not established, not a fact owed by a lesson. After a failed course review, the skill keeps notes with no finding and makes at most one follow-up on the failed subjects with its own review; it adds that run’s notes with no finding and leaves unsupported parts of failed statements open. Nothing stated only by a failed synthesis line is taught as fact. A fact stated by a note with no finding gets a normal mark even when a failed sentence states it too; only the part of the failed sentence that no note with no finding states becomes an `open:` line. If a later reviewed statement of the same course research contradicts an item of a note with no finding, give that item an `open:` line, not a factual line. For `RESEARCH.md`, take items from a note’s summary line as well as its body; a statement made only in its summary still gets a line. PATH-FORMAT.md describes the course file and its renumbering rule.

`teach depth` adds the notes behind course items marked for this lesson's line to its cited entries and lesson-inventory sources; this addition does not select the synthesis. The depth reader's P5 method still judges every `line N` item in the lesson plan as `safe later`, `needed here` or `cannot judge`. Lint and depth receipts hash the whole optional course file, so any change makes their previous receipts stale, including changes to items marked for this lesson.

## Legacy format 1 example

A published format 1 compatibility example. It receives the old-format warning. It is `test/fixtures/teach/lessons/0001-good.html`, which otherwise draws no `teach lint` finding in the fixture workspace `test/fixtures/teach`; its citations are entries of the test suite's fixture vault (`fixtureVault` in `test/helpers.mjs`), not of a real vault:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>What fx returns</title>
<link rel="stylesheet" href="../assets/lesson.css">
</head>
<body data-lesson="0001-good" data-introduces="fx">
<h1>What fx returns</h1>

<section data-block="prereq" aria-label="before you start">
<p>Read <a href="../GLOSSARY.md#term">Term</a> first. The reference page is <a href="../reference/good.html">the fixture note</a>.</p>
</section>

<section data-block="mission" aria-label="why this lesson">
<p>This lesson gets you to predict what fx prints for a given input. A function here scales the number it is given by one fixed factor, so its output can be predicted from its input.</p>
</section>

<section data-block="model" aria-label="the model">
<p>A function takes an input and gives back an output. <dfn>fx</dfn> is the fixture function: it takes one number and returns that number scaled by a fixed factor, so every call is a straight line through the origin.</p>
<figure><svg viewBox="0 0 200 60" role="img" aria-label="n goes into fx and 6n comes out"><rect x="70" y="15" width="60" height="30" fill="none" stroke="currentColor"/><text fill="currentColor" x="100" y="35" text-anchor="middle" font-size="14">fx</text><text fill="currentColor" x="30" y="35" text-anchor="middle" font-size="14">n</text><text fill="currentColor" x="170" y="35" text-anchor="middle" font-size="14">6n</text><line x1="45" y1="30" x2="70" y2="30" stroke="currentColor"/><line x1="130" y1="30" x2="155" y2="30" stroke="currentColor"/></svg><figcaption>fx maps n to 6n.</figcaption></figure>
<p>The factor is six, so fx(7) is 42. <a data-cite="2026-01-01-fx-doc">[1]</a></p>
</section>

<section data-block="fact" aria-label="the facts">
<p>The body of fx is <code>return n * 6;</code>. <a data-cite="2026-01-01-fx-snippet">[2]</a></p>
<p>Called with 7, fx returns 42. <a data-cite="2026-01-01-fx-experiment">[3]</a></p>
</section>

<section data-block="example" aria-label="worked example">
<p>The source of fx, from the snippet <a data-cite="2026-01-01-fx-snippet">[2]</a>:</p>
<pre><code>export function fx(n) { return n * 6; }</code></pre>
<pre><code>$ node -e "console.log(fx(7))"
42</code></pre>
<p>Input <code>7</code>, output <code>42</code>, from the experiment <a data-cite="2026-01-01-fx-experiment">[3]</a>.</p>
</section>

<section data-block="quiz" aria-label="check yourself">
<script type="application/json" data-quiz>
{ "items": [
  { "q": "What does fx(7) return?", "options": ["42", "13", "49"], "correct": 0,
    "why": ["Seven times six is 42.", "That adds six, fx multiplies.", "That squares seven."] },
  { "q": "What does fx do to its input?", "options": ["adds six to the value", "multiplies it by six", "squares the number"], "correct": 1,
    "why": ["Adding six would give 13 for 7.", "Right: n * 6.", "Squaring would give 49 for 7."] },
  { "q": "What does fx(3) return?", "options": ["12", "36", "24", "18"], "correct": 3,
    "why": ["That is three times four.", "That is six squared.", "That is three times eight.", "Three times six is 18."] }
] }
</script>
</section>

<section data-block="step" aria-label="do it yourself">
<p>Run <code>fx(3)</code> in a Node shell. You should see <code>18</code> printed.</p>
</section>

<section data-block="sources" aria-label="sources">
<ul>
<li><a data-cite="2026-01-01-fx-doc" href="https://example.org/fx">2026-01-01-fx-doc</a> (recommended read)</li>
<li><a data-cite="2026-01-01-fx-snippet">2026-01-01-fx-snippet</a></li>
<li><a data-cite="2026-01-01-fx-experiment">2026-01-01-fx-experiment</a></li>
</ul>
</section>

<section data-block="followup" aria-label="follow up">
<p>You can ask Claude follow-up questions in the terminal where this course runs.</p>
</section>

<script type="module" src="../assets/quiz.js"></script>
</body>
</html>
```

Requirement entries may carry an optional `procedures` array of unique procedure IDs. Every requirement mapped to a procedure must pass in the same check run. Record that check with `procedures`, `check_attempt` and `check_digest`; see `LEARNING-RECORD-FORMAT.md`. A general pass, opening answer, supplied answer, completed mark, familiarity claim or superseded record is insufficient.

Format 2 closed hints may name a requirement, question or step ID. A targeted solution uses `data-for` naming its activity; the checked task's one bare `data-solution` remains valid. Required explanation, limits and caveats stay visible outside these disclosures and skippable examples. Keeping teaching text open is the owner's rule.


## Format 2 standalone export

For each checked task or checked project, author `evidence/NNNN/export.json` with exactly this schema:

```json
{
  "version": 1,
  "files": [
    {"path":"evidence/0004/check.sh","sha256":"<sha256>","executable":true},
    {"path":"evidence/0004/setup.sh","sha256":"<sha256>","executable":true},
    {"path":"evidence/0004/requirements.json","sha256":"<sha256>","executable":false},
    {"path":"fxctl","sha256":"<sha256>","executable":true}
  ],
  "runtimes": ["bash", "node >=24.12.0"]
}
```

Each file entry has exactly `path`, `sha256` (64 lowercase hexadecimal characters), and `executable` (the owner executable bit). Paths are workspace-relative. Include transitive dependencies and any solution files scripts load. A root executable entry with a shebang identifies a tool stand-in; other root files are not allowed. Put supporting data under a workspace subfolder. `check`, `reset`, `runtime/` and the generated classic widget are reserved.

`TASK_EXPORT_INVALID` reports an absent or invalid manifest for a format 2 checked lesson or draft. Lint does not run scripts. Export checks declared bytes and permissions, missing files, links at every path component, traversal, dot paths and case collisions before writing. Attempts, learning records and author failure captures are not dependencies to ship. Review every transitive dependency: a script that loads an undeclared file is not export-ready. Static manifest validation cannot infer arbitrary dynamic loads; the design reader checks completeness.

Initialize the course identity by opening a format 2 lesson through the server before exporting. Export preflight reads that UUID without creating state. The copy contains portable `check` and `reset` wrappers, pinned dependencies and the plugin's shared Node checker runtime. Read the scripts before running them. They run with your user's permissions and are not sandboxed. Generated commands have linked expected results. Stand-in instructions reuse an authored marked command beginning with `./` and the stand-in name and its linked expected result. Incomplete authored arguments stay incomplete. Missing invocation or result markup refuses export.

The copy uses the exact validated teach-2 bundle plus a separately hashed classic widget. The root `export.json` records its course UUID, fresh export UUID, task mapping and derived-file hashes. Recordings and their pause attributes remain available offline.

Browser resume state uses course UUID, export UUID and lesson ID, without fetching under `file://`. Every fresh copy starts without the author's answers and marks. Finalize attempt keeps retry history. Download answers produces results version 2 with course/export/lesson IDs, question revisions, answers, skipped IDs and check results. Shell checks save their results files in `attempts/`; the page does not observe a shell run. Use Import results for this lesson, or set a Completed mark yourself. Marks are resume information, never learning evidence.

Import validates the whole file before writing and regrades answers from current definitions. Changed question or check revisions are refused. Supplied scores and procedure flags are ignored. Version 1 results keep their old importer. A storage failure says “Not saved in this browser.” and retains a downloadable copy in memory. A moved copy or another browser may need a results-file transfer. Browser and print acceptance must be measured on the exported files; DOM tests are not browser evidence.
