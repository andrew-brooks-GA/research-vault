# P8a semantic acceptance pairs

These format 2 pages are human-run reader inputs, beside the depth pairs. They are not model results or complete lint workspaces. No test runs a model. Each pair changes only the named design decision. Other verdicts may be affected by that same decision; the expected statuses below concern the named verdict, not the aggregate.

| Pair | met.html | not-met.html | Changed decision |
|---|---|---|---|
| V01 | MET | NOT MET | Example uses another input versus giving the attempt's answer. |
| V02 | MET | NOT MET | Intermediate result beside the command versus delayed until final retrieval. |
| V03 | MET | NOT MET | Wrong-option explanation names the misreading versus “Try again.” |
| V04 | MET | NOT MET | Observable saved value versus “It works.” |
| V05 | MET | NOT MET | Topic boundary versus a boundary between command and result. |
| V06 | MET | NOT MET | Sparse key-point cues versus marking ordinary surrounding text too. |
| V07 | MET | NOT MET | Input limit before use versus deferred to lesson two. |
| V08 | MET | NOT MET | Retrieval of the multiplication rule versus the decorative file name. |
| V09 | MET | NOT MET | Writing and reading in separate steps versus merged into one step. |
| V10 | MET | NOT MET | Descriptive heading versus “More stuff”. |
| V11 | MET | NOT MET | Dark text on white versus near-white text on white. |
| V12 | MET | NOT MET | Documented long --input flag versus short -i. |

For each page give a fresh design reader only: that page, DESIGN-CHECKLIST.md, this pair's PATH.md and PLAN.md, the linked teach-2 lesson.css and quiz.js, task/requirements.json, task/check.sh, task/setup.sh, task/solution.sh, task/checker-failures.json, and rendering evidence captured for that page. State that there is no brand, no recording, no lab, and no passed procedure evidence. The fixture tool's accepted flag forms are defined in the plan. Do not supply this expected-status table to the reader.

The common checker failure was captured by running check.sh in an empty fixture folder. It uses protocol 2 and is pinned by the checker hash. It is shared unchanged by both pages; V03 changes only a quiz explanation. The tool and lesson are fictional, with their rules defined in the plan. No claims about a real product or measured learning follow.

Before expecting MET for a criterion that includes rendered behavior, a person must open the selected page in a browser and capture its applicable light/dark/OS-dark, narrow, keyboard, Copy, position-restoration and print observations. For print capture backgrounds both enabled and disabled. Keep each artifact with a record identifying the page bytes, mode, action and result. Supply only the selected page's evidence to its reader. The committed pairs do not contain fabricated browser or print observations. Without the required rendering evidence, CANNOT JUDGE is the correct result for that part, including V11; missing evidence must never be converted to NOT APPLICABLE. A demonstrated failure may still give NOT MET.

Run each variant in a fresh reader session, with the same checklist and shared task files. Save the complete JSON reply and its quoted evidence for every criterion. In a separate human record, list the pair, page hash, checklist and agent hashes, rendering record, reader identity, actual status and quoted evidence. Compare the named verdict to the table only after both replies are captured. Record disagreements; do not alter the expected status to match the reader. These manual runs remain pending. Source scans establish neither semantic discrimination nor a learner benefit.

For command-driven trials, copy the chosen page to a scratch course's drafts/0001-factor.html, install the teach-2 bundle, adjust only the asset URLs to that course, copy PATH.md and PLAN.md to their normal locations and the shared task files to evidence/0001/. Use the same adaptation for both variants. Run teach render for that scratch lesson, then teach design (which finds its rendering record), then record the returned JSON using teach design-record. Keep the scratch course and captured results outside these canonical paired pages.

The shared pages inherit the bundle theme colours. Only V11/not-met.html sets a deliberate low-contrast colour pair. Every save-result example demonstrates writing and reading back example.txt. Without a current rendering record, a page that meets the static part still gets CANNOT JUDGE for each applicable rendered part in the checklist; the table assumes current rendering evidence.
