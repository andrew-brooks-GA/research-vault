# Lesson design checklist

Owner decision (2026-12-13): the page’s one lab section stands before the first step or block that uses it, including a worked example’s lab-start instruction or first command needing the lab. In format 2 it is inside that step’s segment or before it. Cite the experiment there. A lab after the task and before the debrief is valid when no earlier step uses it. Check the actual dependencies; lint’s `WARN_LAB_AFTER_USE` is a conservative warning.

These are the twelve adopted verdicts of the synthesis **Lesson design for attention difficulties without cost to other learners: what the checked evidence supports** (2026-12-11), mapped to table B of the approved lesson format 2 contract (2026-12-12). The verdicts are the synthesis author's inferences, not a claim that this plugin has measured learning. No study establishes the whole text-beside-terminal design or that all choices are cost-free.

A structural lint pass does not establish a semantic verdict.

Use MET, NOT MET, NOT APPLICABLE or CANNOT JUDGE for each V01–V12. Quote the supplied evidence, name its relative file and location, and explain the judgment. Use CANNOT JUDGE for a rendered part only when the rendering record is missing or stale for the page, never for a static part. The lists below define the boundary for every verdict. With a current record, use and quote its observations; a failed or unrun required check is NOT MET, not a claimed observation. A demonstrated static failure makes the verdict NOT MET even without a record. Otherwise any required rendered part without a current record makes the verdict CANNOT JUDGE. Static markup alone does not prove browser behavior. If a static requirement lacks supporting material, mark it NOT MET and name the missing support; do not invent it.

Keeping teaching text open is the owner’s rule. Hints, solutions and model answers stay closed; required explanation, limits and caveats stay open before use. The three-term cap is an untested project limit. The one-new-structure rule is an untested project limit. These are not additional research verdicts. A completed mark shows position, not learning. The owner requires a recorded passed check before a procedure counts as known.

## V01. Worked example before a new procedure

Condition: Adopt with a condition: the procedure is new to the learner. Let an experienced learner skip it. The wider order of attempt and instruction is unsettled. Evidence includes experiments and a meta-analysis; no checked study tests this on learners with ADHD.

Check: Compare named procedures in the path line, plan, page and supplied procedure evidence. Check novelty, another object, a complete demonstration before the attempt, and the visible skip link's destination.

Pass: Each new procedure is demonstrated on another object before use. The example remains visible, does not give the task's answer, and the skip lands at the attempt without claiming completion.

Fail: A new procedure is attempted first, the demonstration is incomplete, it supplies the task answer, or the skip misses the attempt.

Not applicable: No procedure is attempted, or supplied passed-check evidence establishes that every attempted procedure is already known. Name which condition is absent; missing records leave a procedure new.

Static:
- Novelty from passed-check records; example order, other object, every procedure step, visible markup and skip destination. A worked example demonstrates every step of its procedure.

Rendered:
- None. Runtime position is assessed under V12.

## V02. Result straight after each step

Condition: Adopt with a condition: keep the command and its result visible with the feedback. The ADHD case in lessons is untested; laboratory findings do not settle it. The contract extends this rule to a question and its feedback. That extension is a project decision. Immediate feedback has no established universal advantage.

Check: Inspect each action's way to judge its result, the placement of feedback, checker outputs, scripts and supplied rendering evidence.

Pass: Each action has an immediate way to judge its result, with command or question, result and feedback retained together. Intermediate actions that need feedback have it before proceeding.

Fail: Checking is delayed until the end despite intermediate decisions needing it, or feedback replaces the command or result.

Not applicable: There are no actions or questions needing feedback.

Static:
- An immediate expected result for each action; command/result placement and checker output.

Rendered:
- Question feedback: select each question, observe result and explanation together immediately, retained when another control is used.

## V03. Feedback says what was wrong

Condition: Adopt for all feedback, based on a meta-analysis with heterogeneous effects; no checked study tests this on learners with ADHD.

Check: Read every wrong-option explanation and the task or lab checker files and stored failure outputs. A hint is not a substitute for diagnosis.

Pass: Feedback identifies the mismatch or misreading. “Expected 42; found 13” and “You added six” can pass. The diagnosis remains available when hints are off.

Fail: “Wrong” or “Try again” alone, a missing diagnosis, or a diagnosis available only as a hint.

Not applicable: There are no questions or checked actions that can fail.

Static:
- Every wrong-option explanation names the misreading; checker files and supplied failure outputs separate diagnosis from hints.

Rendered:
- None. Feedback display is assessed under V02.

## V04. Expected output after each command and completed-step marks

Condition: Adopt for all commands and steps. Evidence is guidance, not tested. No checked study tests this on learners with ADHD; the guidance establishes no cost or benefit to other readers.

Check: Match each command to its linked, non-empty expected result and each step to a completed control. Check that the result is observable and belongs to that action.

Pass: Results say what the learner can observe, including “No output” for silence. Every step has a completed mark.

Fail: “It works”, an unrelated result, a missing result or a step without a completed control.

Not applicable: There are no commands and no procedure steps. If only one is absent, assess the other.

Static:
- Each command has its own observable expected result; every step has a completed checkbox.

Rendered:
- Keyboard completed marks and their restoration after reload.

## V05. Meaningful learner-advanced segments

Condition: Adopt for all explanations. Applying multimedia and paused-video results to text is an inference. Segmentation can take more time; ADHD video outcomes measured errors and hesitations, not later learning.

Check: Compare topics with segment boundaries and navigation. Inspect logical action boundaries in supplied recordings and replay evidence.

Pass: Boundaries follow meaningful topics or actions. The learner advances. Navigation leaves teaching text visible; recorded demonstrations stop at logical actions when present.

Fail: Arbitrary sentence-sized splits, a long unrelated block, forced advance, or recorded action boundaries without the needed stops.

Not applicable: There is no explanation or demonstration to segment. A missing recording is inapplicable only to the recording part, not the text page. Missing or stale rendering records leave playback CANNOT JUDGE.

Static:
- Meaningful topic and action boundaries; learner navigation links; teaching remains in the document; recording marks match logical actions.

Rendered:
- Replay starts paused and stops at each mark, when a replay exists. No replay makes only this part not applicable.

## V06. Mark a few key terms or steps

Condition: Adopt for all teaching content. Avoid flashing and excessive cues. Signalling evidence includes meta-analysis and experiments; no checked study tests this on learners with ADHD. Repeated-cue observations in the vault were model judgments, not learner measurements.

Check: Judge importance and sparseness of data-key-point marks. Inspect page styles, loaded stylesheets and brand styles, then use the exact rendered checks below, including animated ancestors.

Pass: A few cues distinguish important terms, relations or steps without flashing or competing with one another.

Fail: Repeated emphasis makes every point equally important, cues mark incidental names, or a cue flashes.

Not applicable: There is no teaching content with a key point.

Static:
- Key-point importance and sparseness; competing emphasis; authored motion rules, including ancestors.

Rendered:
- Rendered key-point contrast and absence of animation on marks, descendants and ancestors.

## V07. Keep needed detail. Cut only unrelated material

Condition: Adopt for all teaching content. Evidence combines meta-analysis and guidance; no checked quote says needed content is a seductive detail. No checked study tests this on learners with ADHD.

Check: Compare the goal, task, path line and plan to instruction before use. Inspect line N deferrals for present dependencies. The depth reader separately checks completeness against sources.

Pass: The learner has needed instruction, limits and caveats before use. Unrelated material does not distract from the goal. Required detail remains visible under the owner's rule.

Fail: A required instruction is absent, weakened, hidden or deferred past its first dependent action; or unrelated material interrupts the teaching.

Not applicable: There is no teaching or dependent task. Shortness alone never establishes sufficiency.

Static:
- Needed instruction, limits and caveats before use; no unrelated distractions or unsafe deferrals.

Rendered:
- None.

## V08. Question before a segment and retrieval after it

Condition: Adopt with a condition: target what needs remembering. Prequestion gains are target-specific; the ADHD retrieval finding is for word pairs, not technical lessons.

Check: Match opening, segment retrieval and final retrieval questions to the taught rule, including reading courses. Inspect target meaning, not only an ID match.

Pass: Questions retrieve the needed ideas, follow the relevant teaching, and include final retrieval. Opening questions precede teaching and do not count toward a grade; questions can be skipped.

Fail: A decorative example name replaces retrieval of the taught rule, questions miss necessary targets, or the opening/retrieval order is wrong.

Not applicable: Nothing is taught or needs remembering. Navigation-only segments need no opening item; this does not exempt other teaching segments or lesson retrieval.

Static:
- Question targets and opening/retrieval/final order; opening questions excluded from grading in the script.

Rendered:
- Skipping a question displays Skipped.

## V09. Short one-topic paragraphs and numbered single-action steps

Condition: Adopt with a condition: do not remove needed instruction to shorten the page. Evidence is guidance, not tested. Neither a word-count limit nor a number of new terms before action is established by the research.

Check: Read paragraphs for one topic and procedures for one action per step. Look for procedures hidden in prose.

Pass: Paragraphs have one topic, steps have one action, and procedures with three or more actions are numbered. Instruction remains sufficient and results stay with their steps.

Fail: Unrelated topics share a paragraph, three actions lack a numbered list, or “Write the file and run it” is treated as one action.

Not applicable: There is no prose or procedure. Absence of steps does not exempt prose.

Static:
- One topic per paragraph, one action per step, numbered procedures, sufficient instruction.

Rendered:
- None. Narrow layout is assessed under V11.

## V10. Outline headings, one style per level, few competing call-outs

Condition: Adopt for all pages. Evidence is guidance, not tested; applying interruption observations about ads and pull quotes to lesson call-outs is an inference.

Check: Judge heading meaning and outline, consistent level styles and competing call-outs in page, stylesheet, brand.

Pass: Headings describe the content and form an outline, each level has one consistent style, and call-outs do not interrupt reading or compete for attention.

Fail: Vague or misleading headings, inconsistent styles at one level, or call-outs competing with the lesson thread.

Not applicable: Never for a lesson page; every lesson needs an outline.

Static:
- Meaningful heading outline, consistent stylesheet rules per level and few competing call-outs.

Rendered:
- None. Narrow layout and print are assessed under V11.

## V11. Solid background, contrast, and clear spacing

Condition: Adopt for all pages. Evidence is guidance, not tested. Theme preference and line length remain unsettled; neither is a research mandate. No checked study tests this on learners with ADHD.

Check: Inspect the page, stylesheet, brand and rendering evidence for solid text backgrounds, adequate contrast and spacing. Use the exact rendered checks below; do not infer visual observations beyond them.

Pass: Files establish solid backgrounds and clear spacing. The rendered checks below establish contrast, narrow layout and print behavior. Use the project's existing contrast threshold, not a new research-derived threshold.

Fail: Patterned text backgrounds, insufficient contrast, crowded or obscured text, or print that loses necessary content.

Not applicable: No whole-page exemption. An unused brand makes only branded rendering inapplicable.

Static:
- Solid background declarations, spacing rules and explicit colour faults in page, stylesheet and brand.

Rendered:
- At 360 px the body has no horizontal scroll. Light, explicit dark and OS-dark computed contrast for body text, links, muted text, command text and key-point marks meets the existing 4.5:1 threshold. Print shows unmarked questions, answers after the lesson, no hint or solution beside its task, and a white page background.

## V12. Pasteable commands and visible position

Condition: Adopt for all commands and lesson navigation. Prefer a long flag when it exists. Evidence is guidance, not tested; no checked study tests this on learners with ADHD.

Check: Inspect command purpose, folder context, prompt prefixes, flag availability, useful current/completed position labels, scripts and supplied interaction evidence. Require evidence when flag availability is unclear.

Pass: Commands can be pasted alone, have clear purpose and context, and use available long flags. Position labels help the learner return after an interruption.

Fail: Prompt prefixes are copied, output is included as command text, a short flag is used when its long form is available, or position labels are unhelpful.

Not applicable: The command part is absent when there are no commands; navigation still applies. If the files do not establish an available long flag, identify that unmet static requirement. Missing or stale rendering evidence is CANNOT JUDGE for the rendered part.

Static:
- Pasteable commands, purpose, folder context, available long flags, useful segment and step labels.

Rendered:
- Copy contains exactly command text without expected output; map current/completed state; saved answers, completed marks and position return after reload. The `lab` check observes lab requests, running/final feedback and enabled/disabled controls using stand-in replies, including Run and Check my work success/failure, Reset and overlapping Stop. It is not applicable without a lab section; verification applies when configured. This checks the controls, not real lab execution.
