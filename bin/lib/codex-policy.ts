export function codexInstructions(role: string, policy: string): string {
  const body = policy.replace(/^---\n[\s\S]*?\n---\n/, '');
  if (role !== 'claims-reviewer') return body;
  const output = body.search(/^4\. Output:/m);
  if (output === -1) throw new Error('claims reviewer policy is missing 4. Output:');
  return `${body.slice(0, output).trim()}

Do not soften findings. Give each claim that is not supported the smallest change that would fix it: narrow the wording, capture a probe run as an experiment, or capture the source. An id with no entry makes the claims that rest on it \`unsupported\`, with the id named. A file you could not open is \`unread\` instead.

Where the text above speaks of a table row or cell, give a claim of its own in \`claims\`, or its \`evidence\`. When an omitted entry contradicts the draft, the verdict is \`contradicted\`. Put the entry's id and words in \`evidence\`, and begin \`fix\` with the id.

Your final message has the form that the \`reply format:\` section gives, and nothing else.
`;
}
