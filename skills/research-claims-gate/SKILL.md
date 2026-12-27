---
name: research-claims-gate
description: Use when a draft that cites vault evidence is about to be shown, sent or taught (a teach lesson or reference doc, a vault synthesis, a document the project's binding gates). Checks citations, derives the evidence list from the vault, dispatches one fresh research-vault:claims-reviewer, and records the verdict in the claims ledger (the repo's, or the vault's for an entry outside any bound repo) keyed to the draft's content hash. Not a style check and not the research itself.
argument-hint: "<draft path> [snippet and experiment ids]"
---
# Claims gate

A fresh reviewer checks claims in changed units (all units on first review) against the evidence list and entries its omitted-entry search finds. The ledger, `.research-vault-ledger.jsonl` at the repo root (or in the vault for an unbound entry), keys verdicts to the draft's content hash. Edits to a unit or a page's referenced image, script or `evidence/NNNN/requirements.json` reopen the affected unit. Run `gate status <file> --check` to confirm coverage and `gate staged --check` before committing.

The Stop hook reminds you on the first stop of each turn if a changed gated file or an existing changed dependency (an image, script or `requirements.json`) lacks `PASS` or `MERIT`. It blocks that stop, names the file and the `gate record` command, and allows the next stop. On error it reports the skip and allows the stop. The reminder repeats on later turns until the verdict is recorded or the file is no longer changed, for example after a commit. A background task notification starts a new turn. While review runs, report it pending and stop.

## Paths

- CLI: `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs"`. Use the full CLI path with the plugin directory written out in every command and give that path to every subagent, because the plugin-root variable is unset in Bash for both the controller and its subagents. Run every command below from the bound repo root (the directory holding `.research-vault.json`). For a vault entry outside any bound repo, run from the vault's parent with `--vault <path>` or `RESEARCH_VAULT_PATH` set; the ledger then lives in the vault.
- Vault path: the `vault` value in `.research-vault.json`, as an absolute path.
- `GATE-LOG.md`: in the teach workspace if the draft sits under a directory holding `MISSION.md`, else at the repo root. Append-only; do not edit earlier entries.

## Steps

If no draft was named, ask which file to gate.

0. **Citations clean.** Run `check --check <draft>`. Any `uncovered` or `stale` row stops the gate: capture the source (`--store-body --ack-data-egress` when the quoted text matters; a source already in the vault gets its text in step 1a) or re-verify the entry, then run it again. Dispatch only on exit 0.
1. **Evidence list.** Run `gate evidence <draft> --extra <ids> --changed`, `<ids>` comma-separated (omit `--extra` when there are none).
   - For a Markdown draft with headings, and for a short lesson page, the list holds, beside the `--extra` ids and the sources behind a listed note, the citations inside the changed units, in a comment, in prose or in a step's `data-cite`. A changed table row with none takes its section's; no changed unit, or one with none, gives the whole file's (a short page's `rest` with none adds nothing beside a changed step). So give each section of a Markdown draft its evidence in a comment on its own line under the heading, `<!-- evidence: <id> <id> -->`. `<ids>` are then the ids no citation in those units carries. For any other draft, `<ids>` are its `snippet` and `experiment` ids.
   - Copy the output as printed, untrimmed. Keep its last two lines, `dispatch hash: <hash>` for step 3 (code drafts, packets and drafts with no changed units get none) and `review hash: <hash>` for step 4. Exclude lines beginning with `gate: ` from the list, including the kept-support notice. They come from standard error and can appear anywhere when a tool combines both streams.
   - The `changed units:` worklist includes units awaiting content approval or pin records and `unit` lines give draft ranges: copy each `verify <unit> <id>@<key>=<version>` line beneath its unit line and record a passing round there to write the record. Among the names are a `data-block` name (`<name>#N` when it repeats), `fact:N` or `quiz:N` for one paragraph or item, `img:<src>`, `script:<src>`, `sec:<slug>` for a heading's section or a short page's step, `sec:<slug>/<first-cell slug>` for a table row, and `rest` for the text and markup outside the block interiors, `fact` paragraphs or steps, with block tags, attributes and quiz settings.
   - A JSON-quoted name followed by ` [name screened]` needed quoting or screening, for example for hidden characters, runs of spaces or `, `. Get real unit names from `gate evidence --changed --json`.
   - Each `image: <workspace-relative path> sha256:<hash>` line names a readable png, jpg, jpeg, gif, svg or webp that the page references under `lessons/`, `reference/` or `assets/`. Claims about an image omitted because of its name are `unsupported` until it has a plain name.

   To cite an excerpt of stored source paragraphs, run `capture --excerpt <source id> --passages <file> --title <title>`. Cite the id in a comment, in prose or in `data-cite`. `--extra` refuses excerpt ids. An excerpt stands in for the source and its address unless the draft or `--extra` names the source or a derived note. Cite the whole source alongside it for absences, broader generalisations or ambiguous passages. Whole-vault rounds can pass with excerpts. A change to stored source text ends verdicts resting on that excerpt.

1a. **Page text.** The list holds the sources behind each note it lists. If it flags a source `no-body` and the user is present, ask once for this gate: may the session fetch those pages and store their text in the vault? Give the count and the hosts, and say the text is copied into the source entries, which go wherever the vault goes. In a subagent, a Workflow agent or a headless run do not ask; the answer is no. On yes, run `capture --fill <id> --ack-data-egress` with `RESEARCH_VAULT_ALLOW_NETWORK=1` set, once for each such source, one command at a time; report each result (`filled`, `kept`, `refused`, `version-floating`, `unreachable`, `no-text` or `too-large`); then run step 1 again. On no, say which claims are likely to fail for want of text, and continue. Do not ask again in the second round.
1b. **Packet, for a run's own synthesis only.** On round one for a research-orchestrate synthesis with stored page text, add `--packet <new empty directory outside the vault> --run <run key>` to step 1. `gate evidence` writes the listed entries with large sources cut to lines within three of a quote checked in that run. It refuses without writing if a source has a quote row from another run or earlier text. On refusal, use whole sources. Otherwise use the `packet:` directory as `Vault:` in step 2 and omit the `packet:` and `review hash:` lines. Never record a packet round with `--reply`; the ledger marks it and neither that round nor a later reply for the same content keeps support. A packet round can fail a draft and cannot pass one: excerpts cannot establish absence, and off-list entries are unavailable. Count and fix `FAIL-as-sent` as in step 3, checking any absence finding against the whole source before editing. For `PASS`, rerun on the whole vault without recording or counting the packet round.
1c. **A large list.** `gate evidence` prints the size of its list on standard error. When it says the list is over 1000000 bytes, make the list smaller before you build a packet or dispatch, in this order.
   - Units named as having taken the whole file's evidence: give each section its own evidence comment. When a unit such as a title makes no claim, give it the evidence comment of the section it introduces, so that it no longer brings in the whole file's list.
   - A long source the draft cites directly: cite an excerpt in its place (step 1). This does not shorten the list for a source that is there behind a note.
   - Still over, and the document may be delivered as several files: split it along its top-level headings into files that stay separate. Each file is its own draft with its own verdict. Measure each with `gate evidence` before you decide on the split, since a file can still be over. Do not split a document that has to stay one file: verdicts on pieces of it approve nothing.

   After any of these changes start again at step 0: the citations are checked again, step 1 gives a new list, and only the hashes that this run of it prints are used; a packet made before the change is not used.

   When none of these fits, dispatch the round and say in your report how large the list was. The size is a signal and not a refusal.
2. **Dispatch.** ONE subagent: Agent tool, `subagent_type: research-vault:claims-reviewer` (use the qualified name), no `model`, not a fork. The prompt is exactly:

   ```
   Draft: <absolute draft path>
   Vault: <absolute vault path>
   Evidence (read ONLY these vault entries):
   <the step 1 output, verbatim, including its changed units line, without its dispatch hash and review hash lines>
   ```

   The reviewer verdicts only the changed units; the rest keep their verdict or support. Besides the draft, the `image:` lines name the only files outside the vault it may open, with Read. Round caps count per unit, not per draft.

   Nothing else. No summary of the work: it could bias the reviewer.

   A changed `script:<src>` unit means a loaded script is missing or has bytes neither passed nor equal to the plugin's current copy, including on first review. The reviewer does not read script files. Before recording a verdict, the controller reads that script’s change itself (the file or its `git diff`) and records only if it does what the page says.
3. **On `FAIL-as-sent`.** First, when step 1 printed a `dispatch hash:` line and the round was on the whole vault, and before any change to the draft or the vault, write the reviewer's reply word for word to a file outside the repo and the vault and record the round: `gate record <draft> FAIL-as-sent --reply <file> --dispatch <hash>`, with the `dispatch hash:` of step 1 and the same `--extra` ids. The command reads the table and prints the units it keeps: those with rows it can place without doubt, all of them supported. The next `gate evidence --changed` leaves them out for as long as they and their evidence stay as they were and no later round speaks against them. When it prints `none`, with the reason, this reply settles nothing; never edit the reply to change that. Without a dispatch hash (a code draft) the round is recorded without a reply, or not at all, as before. Kept support is no verdict: `gate status` shows none until a round passes. Then fix the draft or the evidence for each failing claim: narrow the claim to what the evidence shows, capture the missing source with a body (for a source already in the vault, the fill of step 1a), or add the probe, re-run it and re-capture the snippet and experiment (the old ones get `verify --id <old id> --method <method> --result outdated --superseded-by <new id>`). Then re-run from step 0. After the second round, decide each surviving finding on its merits: append to `GATE-LOG.md` a heading naming the draft and date, then each finding, the decision and the reasoning. After round two change only the sentences a finding names, and log each change with the finding it answers. If a change after round two adds a claim no finding named, run one more round over every unit `gate evidence --changed` lists, apply its findings, and record `MERIT`, never `PASS`; there is no round after that. Otherwise stop dispatching.
4. **Record.** `gate record <draft> PASS --expect <hash>` when the reviewer's verdict line is `VERDICT: PASS`, or `gate record <draft> MERIT "<GATE-LOG.md heading>" --expect <hash>` after step 3's merit decision; `<hash>` is the `review hash:` line of the step 1 run the last round reviewed, or, for `MERIT` after changes made on merit, of a `gate evidence <draft> --changed` run after the last change to the draft, so that the row names the units kept from failed rounds. When that run lists a unit which was left out of the last round, that unit is open again (its text, its evidence or the reviewer file changed, or the last round ended its support): decide it on its merits and log it too. While a changed unit has a ` [name screened]` name, `gate record` refuses `PASS` and `MERIT` (exit 1, nothing recorded): give the block, image, script or symbol a plain name. A refusal for a changed draft (exit 1) means the draft or a file beside it changed after the review: the changed units (`gate changed <draft>`) go back through review from step 0. Never record `PASS` for a `FAIL-as-sent` verdict. The row stores a hash per unit, so a later edit reopens only the units it touches (`gate changed <draft>` lists them); units untouched since a PASS or MERIT keep it. `gate status <draft> --check` confirms the draft is covered.
5. **Present.** Show the draft with the reviewer's claim table.

## Anti-patterns

| Mistake | Do instead |
|---|---|
| A fork as the reviewer | `subagent_type: research-vault:claims-reviewer`, never a fork |
| `model` on the spawn | Omit it; the agent file pins the model |
| Summarising the investigation in the prompt | Draft, vault and evidence lines only |
| Arguing a finding down | Change the draft or the evidence, or log a merit decision after round two |
| Hand-typing the evidence list | Paste `gate evidence` output verbatim |
| Re-rolling the reviewer for a PASS | Two rounds, then decide on merit in `GATE-LOG.md` |
| Editing or summarising the reviewer's reply before `gate record --reply` | Save it word for word; the command decides what it keeps |
| Recording `PASS` from a round on a packet | A packet round can only fail a draft; a `PASS` needs a round on the whole sources |
