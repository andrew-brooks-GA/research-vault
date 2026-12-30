function marker(text: string, passage: string, words: string, from = 0): number {
  const index = text.indexOf(words, from);
  if (index === -1) throw new Error(`claims gate skill is missing its ${passage} passage: ${words}`);
  return index;
}

function excerpt(text: string, passage: string, first: string, last: string): string {
  const start = marker(text, passage, first);
  const end = marker(text, passage, last, start + first.length);
  return text.slice(start, end + last.length);
}

function replacePassage(text: string, passage: string, words: string, replacement: string): string {
  const start = marker(text, passage, words);
  return text.slice(0, start) + replacement + text.slice(start + words.length);
}

export function codexClaimsSkill(text: string, cli: string, model: string, effort: string): string {
  let setup = text.slice(0, marker(text, 'packet step', '1b. **Packet'));
  setup = replacePassage(setup, 'review description', 'dispatches fresh research-vault:claims-reviewer agents', 'runs a fresh Codex review');
  setup = replacePassage(setup, 'review notifications', 'Background notifications start new turns. While review runs, report it pending and stop.', 'Wait for the review command to end.');
  setup = replacePassage(setup, 'title', '# Claims gate\n\n', '# Claims gate\n\nA round is one review of the current draft and its evidence.\n\n');
  setup = replacePassage(setup, 'evidence handoff',
    '   - Keep the last line, `review hash: <hash>`, for recording. Copy the `changed units:`, `unit`, `verify <unit> <id>@<key>=<version>` and `reply format:` lines as printed. Omit `gate: ` stderr diagnostics.\n', '');
  const citations = excerpt(text, 'large-list citation advice', 'An uncited Markdown unit', 'Put row evidence in cells or row evidence comments.');
  const excerpts = excerpt(text, 'large-list excerpt advice', 'Cite an excerpt instead of a long source cited directly.', 'A note can bring the whole source behind its cited excerpt.');
  const findings = excerpt(text, 'findings', 'Record before acting.', 'Cite finding IDs in append-only `GATE-LOG.md` decisions.');
  const merits = excerpt(text, 'merits decision', 'For a decision on the merits,', 'only at the user’s request.');

  return `${setup}
**A large list.** Shorten lists over 1,000,000 bytes.

- ${citations}
- ${excerpts}

### Run and record the review

\`gate next\` decides each step. Always use a fresh reviewer. Never review your own draft. For an ordinary round, fill in the draft path, a new report path and the review hash as you go. Run one command at a time. Never join these commands with \`&&\`.

\`\`\`sh
${cli} gate next <draft>
${cli} gate evidence <draft> --changed
${cli} host review codex --model ${model} --effort ${effort} --role claims-reviewer --draft <draft> --out <new-report.json>
${cli} gate record <draft> --reply <new-report.json> --expect <reviewHash>
${cli} gate next <draft>
\`\`\`

- At \`next: none\`, run \`gate status <draft> --check\` and \`gate staged --check\`. After any change to the draft or evidence, start again at \`gate next\`.
- Replace \`research-vault\` in a printed command with the launcher above. Keep reports outside the repository and the vault.
- The runner builds the review prompt. Take \`reviewHash\` from the report. Give the same \`--extra\` to \`gate next\`, \`gate evidence\`, the review and \`gate record\`. Use it only for ids the draft does not cite.
- When the output has \`controller reads:\`, compare those scripts with the page yourself. Then add \`--ack-scripts\` to \`gate record\`.
- \`gate next\` exits 0 at \`none\` and 1 at any other action. The review exits 0 for \`PASS\` and 1 for \`FAIL-as-sent\` or \`INCOMPLETE\`. All three come with a report. After exit 2, never use a file at \`--out\`. \`gate record\` exits 0 even when it records a failure. Show its claim table and verdict.
- If \`gate next\` calls for a final round, add \`--final\` to \`gate evidence\` and the review. Record with the command above. A clean final round is provisional. \`gate next\` can still say \`decide\`.
- After a time limit, repeat the review with \`--timeout 30\`.
- Reviews cover the whole round in one reply. If \`gate next\` prints \`--parts\`, leave it out, shorten the evidence and allow more time. If it prints \`--replies\`, replies from a split review are waiting. Stop and say so.

### Handle findings and replies

After an unusable reply, the runner saves the message as \`<out>.unusable.txt\`. Run the record command if the runner prints one. The recorder exits 1 if it also finds the reply unusable. Recording the same bytes again exits 1 with \`already recorded\`. Then run \`gate next\`. At \`ask-person\`, stop. Otherwise, repair only the syntax in a copy and record it with the same round code, hash, settings and findings, or review again.

${findings}

After a correction, the next round leaves out units that still have recorded support, unless only supported units remain.

${merits}

### Use a native reviewer if the CLI is unavailable

If the Codex CLI is missing or cannot read the files, start \`research-vault-claims-reviewer\` in a fresh native Codex session. Send the absolute draft and vault paths with these labels:

\`\`\`
Draft: <absolute draft path>
Vault: <absolute vault path>
Evidence (claims may rest ONLY on these vault entries):
Open another entry only if the permitted search finds it or an \`open finding\` line names it, and only to check for a contradiction.
\`\`\`

The \`--bare\` option asks for one JSON object and nothing else. Below those lines, paste the output of \`gate evidence <draft> --changed --bare\` without its review hash line or stderr diagnostics. Add \`--final\` for a final round and use the same \`--extra\` ids as above. If the reviewer cannot open the draft or a listed entry or image, it lists the paths in \`unread\` and leaves \`units\` and \`outside\` empty.

Save the reviewer's last message unchanged outside the repository and the vault. Record it with \`gate record <draft> --reply <file> --expect <hash> --requested ${model}/${effort}\`, using the hash from \`gate evidence\` and the same \`--extra\` ids. Then run \`gate next\`.
`;
}
