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
   - Run `gate evidence --changed` to see which evidence each unit brings. Put citations in prose, in a comment on its own line under the heading (`<!-- evidence: <id> <id> -->`), or in a short step's `data-cite`. In Markdown, an uncited section inherits from its nearest enclosing section with its own citations. An uncited row takes its section's evidence. Keep claims out of units with no evidence. A summary can ask for the whole draft's evidence with a line containing exactly `<!-- evidence: all -->` outside a code fence. Use `--extra` to supply additional entries such as snippets and experiments.
   - Copy the output as printed, including the `reply format:` section. Keep the last line, `review hash: <hash>`, for recording.
   - The `changed units:` worklist includes units awaiting content approval or pin records and `unit` lines give draft ranges: copy each `verify <unit> <id>@<key>=<version>` line beneath its unit line and record a passing round there to write the record. Among the names are a `data-block` name (`<name>#N` when it repeats), `fact:N` or `quiz:N` for one paragraph or item, `img:<src>`, `script:<src>`, `sec:<slug>` for a heading's section or a short page's step, `sec:<slug>/<first-cell slug>` for a table row, and `rest` for the text and markup outside the block interiors, `fact` paragraphs or steps, with block tags, attributes and quiz settings.
   - A JSON-quoted name followed by ` [name screened]` needed quoting or screening, for example for hidden characters, runs of spaces or `, `. Get real unit names from `gate evidence --changed --json`.
   - Each `image: <workspace-relative path> sha256:<hash>` line names a readable png, jpg, jpeg, gif, svg or webp that the page references under `lessons/`, `reference/` or `assets/`. Claims about an image omitted because of its name are `unsupported` until it has a plain name.

   To cite an excerpt of stored source paragraphs, run `capture --excerpt <source id> --passages <file> --title <title>`. Cite the id in a comment, in prose or in `data-cite`. `--extra` refuses excerpt ids. An excerpt stands in for the source and its address unless the draft or `--extra` names the source or a derived note. Cite the whole source alongside it for absences, broader generalisations or ambiguous passages. Whole-vault rounds can pass with excerpts. A change to stored source text ends verdicts resting on that excerpt.

1a. **Page text.** The list holds the sources behind each note it lists. If it flags a source `no-body` and the user is present, ask once for this gate: may the session fetch those pages and store their text in the vault? Give the count and the hosts, and say the text is copied into the source entries, which go wherever the vault goes. In a subagent, a Workflow agent or a headless run do not ask; the answer is no. On yes, run `capture --fill <id> --ack-data-egress` with `RESEARCH_VAULT_ALLOW_NETWORK=1` set, once for each such source, one command at a time; report each result (`filled`, `kept`, `refused`, `version-floating`, `unreachable`, `no-text` or `too-large`); then run step 1 again. On no, say which claims are likely to fail for want of text, and continue. Do not ask again in the second round.
1b. **Packet, for a run's own synthesis only.** Run `gate evidence <draft> --changed --packet <new empty directory outside the vault> --run <run key>`. Give the reviewer the packet directory as `Vault:` and omit the `packet:` and `review hash:` lines from the prompt. Record the reply with the packet round's review hash. A packet round can fail a draft and cannot pass one. Check a finding about what a page lacks against the whole source.
1c. **A large list.** `gate evidence` prints the size of its list on standard error. When it says the list is over 1000000 bytes, make the list smaller before you build a packet or dispatch, in this order.
   - If the size report names a Markdown section that took the whole draft's evidence, replace `<!-- evidence: all -->` with a comment naming the entries its claims need. Check the new list with `gate evidence --changed`.
   - A long source the draft cites directly: cite an excerpt in its place (step 1). This does not shorten the list for a source that is there behind a note.
   - Still over, and the document may be delivered as several files: split it along its top-level headings into files that stay separate. Each file is its own draft with its own verdict. Measure each with `gate evidence` before you decide on the split, since a file can still be over. Do not split a document that has to stay one file: verdicts on pieces of it approve nothing.

   After any of these changes start again at step 0: the citations are checked again, step 1 gives a new list, and only the hashes that this run of it prints are used; a packet made before the change is not used.

   When none of these fits, dispatch the round and say in your report how large the list was. The size is a signal and not a refusal.
2. **Dispatch.** ONE subagent: Agent tool, `subagent_type: research-vault:claims-reviewer` (use the qualified name), no `model`, not a fork. The prompt is exactly:

   ```
   Draft: <absolute draft path>
   Vault: <absolute vault path>
   Evidence (read ONLY these vault entries):
   <the step 1 output, verbatim, including its changed units line, including the reply format, without its review hash line>
   ```

   The reviewer verdicts only the changed units; the rest keep their verdict or support. Besides the draft, the `image:` lines name the only files outside the vault it may open, with Read. Round caps count per unit, not per draft.

   Nothing else. No summary of the work: it could bias the reviewer.

   Read and compare each script listed under `controller reads:` with what the page says. Pass `--ack-scripts` after that check.
3. **Record the reply.** Save it verbatim outside the repo and vault. Run `gate record <draft> --reply <file> --expect <hash>` with the last evidence hash and the same `--extra` ids. Use `--requested <model>/<effort>` for the settings the session asked for and `--observed <model>/<effort>` when the host reports them. The command derives the verdict, prints the claims table and labels the findings with their ids. Fix a finding by narrowing the claim, capturing its evidence, or correcting the draft. After round two change only the sentences a finding names. For a change that adds a claim after the capped rounds, use `gate evidence <draft> --changed --final` for the final review.
4. **Decision on the merits.** Give each open finding and its id a decision in a section of `GATE-LOG.md`. Run `gate evidence <draft> --changed` again, then `gate record <draft> MERIT "<heading>" --expect <hash>`, with the same `--extra` ids and `--ack-scripts` if needed. Use `MERIT "<heading>" --manual` only when the user asks to accept a draft outside the rounds. Run `gate status <draft> --check` to confirm coverage.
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
