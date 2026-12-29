---
name: research-claims-gate
description: Use when a draft that cites vault evidence is about to be shown, sent or taught (a teach lesson or reference doc, a vault synthesis, a document the project's binding gates). Checks citations, derives the evidence list from the vault, dispatches one fresh research-vault:claims-reviewer, and records the verdict in the claims ledger (the repo's, or the vault's for an entry outside any bound repo) keyed to the draft's content hash. Not a style check and not the research itself.
argument-hint: "<draft path> [snippet and experiment ids]"
---
# Claims gate

A fresh reviewer checks changed units (all on first review) against the evidence list and any omitted entries. The claims ledger, `.research-vault-ledger.jsonl`, lives at the repo root or in the vault for an unbound entry. It keys verdicts to the draft's content hash. Changes to units, referenced images, scripts or `evidence/NNNN/requirements.json` reopen affected units. Run `gate status <file> --check` and `gate staged --check` before committing.

The Stop hook blocks the first stop each turn if a changed gated file or existing changed dependency (image, script or `requirements.json`) lacks `PASS` or `MERIT`. It names the file and the `gate next` command. It allows the next stop and reports skips on error. Reminders end when you record a verdict or the file is no longer changed. Background task notifications start new turns. While review runs, report it pending and stop.

## Paths

- CLI: `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs"`. Use the full CLI path with the plugin directory written out in every command and give that path to every subagent, because the plugin-root variable is unset in Bash for both the controller and its subagents. Run every command below from the bound repo root (the directory holding `.research-vault.json`). For a vault entry outside any bound repo, run from the vault's parent with `--vault <path>` or `RESEARCH_VAULT_PATH` set; the ledger then lives in the vault.
- Vault path: the `vault` value in `.research-vault.json`, as an absolute path.
- `GATE-LOG.md`: in the teach workspace if the draft sits under a directory holding `MISSION.md`, else at the repo root. Append-only; do not edit earlier entries.

## Steps

Run `gate next <draft>` until `next: none`. Follow its action and run unlabelled commands. Read labelled lines as text. Pass extra evidence as comma-separated `--extra <ids>`. If no draft was named, ask which file to gate.

0. **Citations.** Fix the rows named by `gate next`. Capture missing evidence or re-verify stale entries.
1. **Evidence list.** Run the `gate evidence` command printed by `gate next`.
   - Cite entries in prose, in a comment on its own line under the heading (`<!-- evidence: <id> <id> -->`), or in a short step's `data-cite`. A Markdown section can take its enclosing section's evidence. Keep claims out of units with no evidence. A summary can ask for the whole draft's evidence with `<!-- evidence: all -->` on its own line outside a code fence.
   - Keep the last line, `review hash: <hash>`, for recording. Copy the `changed units:`, `unit`, `verify <unit> <id>@<key>=<version>` and `reply format:` lines as printed.
   - A JSON-quoted name followed by ` [name screened]` needed quoting or screening, for example for hidden characters, runs of spaces or `, `. Get real unit names from `gate evidence --changed --json`.
   - Each `image: <workspace-relative path> sha256:<hash>` line names a readable png, jpg, jpeg, gif, svg or webp that the page references under `lessons/`, `reference/` or `assets/`. Claims about an image omitted because of its name are `unsupported` until it has a plain name.

   To cite an excerpt of stored source paragraphs, run `capture --excerpt <source id> --passages <file> --title <title>`. Cite the id in a comment, in prose or in `data-cite`. `--extra` refuses excerpt ids. An excerpt stands in for the source and its address unless the draft or `--extra` names the source or a derived note. Cite the whole source alongside it for absences, broader generalisations or ambiguous passages. Whole-vault rounds can pass with excerpts. A change to stored source text ends verdicts resting on that excerpt.

1a. **Page text.** The list holds the sources behind each note it lists. If it flags a source `no-body` and the user is present, ask once for this gate: may the session fetch those pages and store their text in the vault? Give the count and the hosts, and say the text is copied into the source entries, which go wherever the vault goes. In a subagent, a Workflow agent or a headless run do not ask; the answer is no. On yes, run `capture --fill <id> --ack-data-egress` with `RESEARCH_VAULT_ALLOW_NETWORK=1` set, once for each such source, one command at a time; report each result (`filled`, `kept`, `refused`, `version-floating`, `unreachable`, `no-text` or `too-large`); then run step 1 again. On no, say which claims are likely to fail for want of text, and continue. Ask only once per draft.
1b. **Packet, for a run's own synthesis only.** Run `gate evidence <draft> --changed --packet <new empty directory outside the vault> --run <run key>`. Give the reviewer the packet directory as `Vault:` and omit the `packet:` and `review hash:` lines from the prompt. Record the packet reply like any other, using its review hash. A packet round can fail a draft and cannot pass one.
1c. **A large list.** `gate evidence` prints the size of its list on standard error. When it says the list is over 1000000 bytes, make the list smaller before you build a packet or dispatch, in this order.
   - An uncited Markdown unit brings in no evidence unless it inherits citations. If a unit uses `<!-- evidence: all -->`, name the entries its claims need instead. Check the new list with `gate evidence --changed`.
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

   The reviewer verdicts only the changed units; the rest keep their verdict or support. Besides the draft, the `image:` lines name the only files outside the vault it may open, with Read.

   Nothing else. No summary of the work: it could bias the reviewer.

   Read and compare each script listed under `controller reads:` with what the page says. Pass `--ack-scripts` after that check.
3. **Reply and findings.** Save the reply verbatim outside the repo and vault. Record it in step 4 before acting on findings. Narrow a claim, capture its evidence, or correct the draft. Check a finding about what a page lacks against the whole source. After round two change only the sentences a finding names. Give each decision in the append-only `GATE-LOG.md` section its finding id.
4. **Record.** Run `gate record <draft> --reply <file> --expect <hash>` with the last evidence hash and the same `--extra` ids. Pass `--requested <model>/<effort>` for settings the session asked for and `--observed <model>/<effort>` only when the host reports them. For a decision on the merits, use the printed `MERIT "<heading>" --expect <hash>` command with the decision’s heading. Use `MERIT "<heading>" --manual` only at the user’s request.

   After an unusable reply, get the reviewer's corrected copy or repair syntax only. Reuse the review hash and extra ids. At `next: ask-person`, stop and have a person inspect replies before another submission.

5. **Present.** Show the draft with the reviewer's claim table.

## Anti-patterns

| Mistake | Do instead |
|---|---|
| A fork as the reviewer | `subagent_type: research-vault:claims-reviewer`, never a fork |
| `model` on the spawn | Omit it; the agent file pins the model |
| Summarising the investigation in the prompt | Draft, vault and evidence lines only |
| Hand-typing the evidence list | Paste `gate evidence` output verbatim |
| Editing findings or summarising a reply before `gate record --reply` | Save it word for word. For an unusable reply, follow step 4 |
