#!/usr/bin/env node
// Derived dependency graph of this repo (spec 14): computed from the working tree on every run, never
// stored. Who imports, reads, tests, documents or invokes a file, plus the couplings no path connects.
//   node scripts/deps.mjs          print every broken edge as `<kind> <from> -> <to>`, exit 1 if any
//   node scripts/deps.mjs <id>     distance-1 dependents of a file, cli:<cmd> or npm:<script>
//   node scripts/deps.mjs --hook   PostToolUse: additionalContext naming the edited file's dependents
//   node scripts/deps.mjs --order  leaves-first import levels as `<level><TAB><path>`, exit 1 on a cycle
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from '../bin/lib/git.ts';
import { isRecord, parseJson } from '../bin/lib/unknowns.ts';
import { EXIT_OK, EXIT_FAIL } from '../bin/lib/exit-codes.ts';

type Coupling = [from: string, to: string, why: string, literal?: string | RegExp];
type NamedTarget = { kind: 'invokes-agent' | 'invokes-skill' | 'invokes-command'; file: string };
type Context = {
  files: string[];
  commands: string[];
  commandFiles: Record<string, string>;
  scripts: string[];
  names: Record<string, NamedTarget>;
  topDirs: string[];
  rootFiles: string[];
  flags: Record<string, Set<string>>;
};
type ExtractedEdgeKind = 'tests' | 'import' | 'reads' | 'registers' | 'documents' | NamedTarget['kind'] | 'invokes-unknown' | 'npm' | 'invokes-cli';
type ExtractedEdge = { from: string; kind: ExtractedEdgeKind; to: string };
type Edge = { from: string; kind: ExtractedEdgeKind | 'dispatches' | 'couples'; to: string | undefined; why?: string };
type Graph = { nodes: Set<string>; edges: Edge[]; broken: Edge[] };
type Dependent = { kinds: Set<Edge['kind']>; why: string | undefined };

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CODE_EXT = ['.mjs', '.js', '.ts'];
const READ_EXT = 'mjs|js|ts|d\\.mts|md|json|yml';
const DOC_EXT = `${READ_EXT}|css|html`;
// Every extension in the tree must be in one of these two sets (test/deps.test.mjs). '' is the
// extensionless bin/research-vault shim; dotfiles and LICENSE share it and yield nothing.
export const EXTRACTED: Set<string> = new Set([...CODE_EXT, '.md', '.yml', '.json', '']);
export const IGNORED: Set<string> = new Set(['.cast', '.css', '.html', '.sh', '.d.ts', '.d.mts']);
// Files no extractor reads: release history legitimately names removed files; the graph and its test
// quote every syntax (COUPLINGS rows are couples edges, the sample table is test input); the npm
// lockfile describes external packages.
const UNSCANNED = new Set(['CHANGELOG.md', 'scripts/deps.mjs', 'scripts/deps.ts', 'test/deps.test.mjs', 'tooling/package-lock.json']);
const TEACH_PROFILE_SUMMARY = /^Profiles are .*`teach-profile`.*`AUTHOR-INTERVIEW\.md`|read \[AUTHOR-INTERVIEW\.md\].*\n\s*A profile .*`teach-profile`/m;

// Pairs that depend on each other through something other than a path: a copied value, a printed
// string, a name, a format. Add a row with the change that creates one (AGENTS.md); the test fails
// when either end leaves the tree. Seeded from the 2026-10-27 seven-agent inventory. A row is
// [from, to, why] or [from, to, why, literal]: the optional literal, a string or regex, is the shared
// text itself, and the test fails when either file stops containing it. Give one only when the
// literal really is in both files; a row about two values being equal stays prose.
export const COUPLINGS: Coupling[] = [
  ['bin/lib/lesson-format.ts', 'skills/research-teach/PATH-FORMAT.md', 'P2 procedures path field and exclusive none'],
  ['bin/lib/lesson.ts', 'skills/research-teach/assets/teach-2/quiz.js', 'P2 data-procedure and data-skip-example target markup'],
  ['bin/lib/task-requirements.ts', 'bin/lib/task.ts', 'P2 procedures mapping requires every mapped requirement to pass together'],
  ['bin/lib/task.ts', 'bin/lib/teach.ts', 'P2 passed procedure IDs and named check attempts'],
  ['bin/lib/teach.ts', 'skills/research-teach/LEARNING-RECORD-FORMAT.md', 'P2 procedures check_attempt check_digest and conversation check evidence'],
  ['bin/lib/teach.ts', 'bin/lib/fit.ts', 'P2 active procedure records and referenced check inputs define novelty and fit freshness'],
  ['bin/lib/rubric.ts', 'skills/research-teach/SKILL.md', 'P2 example-first and known-tools rubric rules replace task-first'],
  ['bin/lib/args.ts', 'bin/commands/teach.ts', 'P2 check-file procedures check-attempt and check-digest flags'],

  ['bin/lib/gate.ts', 'agents/claims-reviewer.md', 'format 2 segment, question, frame and rest unit names'],
  ['bin/lib/gate.ts', 'skills/research-teach/LESSON-FORMAT.md', 'format 2 qualified claims hashes and dependency units'],
  ['bin/lib/gate.ts', 'docs/REFERENCE.md', 'format 2 claims unit names and qualified identities'],
  ['bin/lib/gate.ts', 'bin/lib/lesson-format.ts', 'format 2 segment offsets, question script objects and stable IDs'],
  ['bin/lib/args.ts', 'bin/commands/teach.ts', 'teach publish rebuild boolean flag'],
  ['bin/commands/teach.ts', 'bin/lib/lesson.ts', 'format 2 draft over format 1 publication is the rebuild pair'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', 'explicit rebuild request and archive/lessons content-hash filename'],
  ['bin/commands/teach.ts', 'skills/research-teach/LESSON-FORMAT.md', 'rebuild archive and duplicate exception'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', 'rebuild flag, archive layout and gate requirements'],
  ['bin/lib/lesson.ts', 'skills/research-teach/assets/teach-2/quiz.js', 'data-cast-pauses JSON IDs, at seconds and action labels; LESSON_CAST_PAUSES validation'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'LESSON_CAST_PAUSES scope, identity grammar and recording time bounds'],
  ['bin/lib/cast.ts', 'skills/research-teach/assets/teach-2/quiz.js', 'pinned player marker stops, pauseOnMarkers and seeked event adapter'],
  ['bin/lib/teach-pages.ts', 'skills/research-teach/LESSON-FORMAT.md', 'project headings one level below Lessons'],
  ['bin/lib/teach-pages.ts', 'skills/research-teach/SKILL.md', 'course index project heading nesting'],
  ['bin/lib/teach-server.ts', 'SECURITY.md', 'lesson-state route allowlist, request checks and atomic workspace state persistence', '/lesson-state'],
  ['bin/lib/teach-server.ts', 'skills/research-teach/assets/teach-2/quiz.js', 'lesson-state GET/POST operations, revision conflicts and Not saved response handling', '/lesson-state'],
  ['bin/lib/teach.ts', 'schema/teach.schema.json', 'format 2 attempt parallel ID/revision/answer/role arrays, skips, coverage and retrieved records'],
  ['bin/lib/teach.ts', 'skills/research-teach/LESSON-FORMAT.md', 'question-v2 and step-v2 hash tuples, workspace state fields and immutable attempt fields'],
  ['bin/lib/teach.ts', 'skills/research-teach/SKILL.md', '.teach-state workspace location and ignore instructions'],
  ['bin/lib/teach-server.ts', 'docs/REFERENCE.md', 'lesson-state routes, operations, conflict and storage error responses'],
  ['skills/research-teach/assets/teach-2/quiz.js', 'skills/research-teach/assets/teach-2/lesson.css', 'bundle identity property, segment status, question and print-view selectors', '--teach-asset-bundle'],
  ['skills/research-teach/assets/teach-2/quiz.js', 'bin/lib/lesson-format.ts', 'format 2 question IDs and roles, segment and completed-step markup, authored page order'],
  ['skills/research-teach/assets/teach-2/quiz.js', 'bin/lib/teach.ts', 'format 2 stable-ID answers, skip states, revision maps and attempt grades'],
  ['skills/research-teach/assets/teach-2/quiz.js', 'skills/research-teach/terminal/terminal.mjs', 'mismatch capture blocks later-injected Run buttons'],
  ['skills/research-teach/assets/teach-2/quiz.js', 'skills/research-teach/assets/teach-2/reading.html', 'question feedback, skips, completion, print and mismatch message'],
  ['skills/research-teach/assets/teach-2/quiz.js', 'skills/research-teach/LESSON-FORMAT.md', 'format 2 persisted state, revisions, retry and recovery download'],
  ['skills/research-teach/assets/teach-2/quiz.js', 'skills/research-teach/SKILL.md', 'format 2 workspace persistence and immutable attempts'],
  ['bin/lib/teach-assets.ts', 'scripts/teach-bundle.mjs', 'teach-2 bundle identity, format and manifest members'],
  ['bin/lib/teach-assets.ts', 'skills/research-teach/assets/teach-2/bundle.json', 'shipped format 2 identity and file hashes'],
  ['scripts/teach-bundle.mjs', 'skills/research-teach/assets/teach-2/bundle.json', 'generated SHA-256 bundle manifest'],
  ['skills/research-teach/assets/teach-2/bundle.json', 'skills/research-teach/assets/teach-2/lesson.css', 'bundle member hash and CSS bundle identity'],
  ['skills/research-teach/assets/teach-2/bundle.json', 'skills/research-teach/assets/teach-2/quiz.js', 'bundle member hash and JavaScript bundle identity'],
  ['skills/research-teach/assets/teach-2/bundle.json', 'skills/research-teach/assets/teach-2/reading.html', 'bundle member hash'],
  ['bin/lib/teach-assets.ts', 'bin/commands/teach.ts', 'upgrade success message names teach-2'],
  ['bin/lib/teach-assets.ts', 'bin/lib/lesson.ts', 'bundle compatibility and asset finding codes'],
  ['bin/lib/teach-assets.ts', 'test/teach-assets.test.mjs', 'immutable bundle layout and regeneration instruction'],
  ['bin/lib/teach-assets.ts', 'skills/research-teach/LESSON-FORMAT.md', 'bundle identity, upgrade and lint contract'],
  ['bin/lib/teach-assets.ts', 'skills/research-teach/SKILL.md', 'format 2 upgrade operation and old asset preservation'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', 'teach assets upgrade command and exit codes'],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the usage line includes assets upgrade', 'assets upgrade <workspace>'],
  ['bin/lib/lesson-format.ts', 'skills/research-teach/LESSON-FORMAT.md', 'format 2 segment scope, local identity grammar and question roles'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'format 2 structural finding codes, question minimum, frame and local order'],
  ['bin/lib/lesson.ts', 'skills/research-teach/SKILL.md', 'draft format 2 requirement and questions in reading courses'],
  ['bin/lib/lesson-format.ts', 'test/lesson-format.test.mjs', 'format 2 segment model and ordered question collection'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'format 2 page model and lint acceptance cases'],
  ['agents/fit-reader.md', 'bin/lib/fit.ts', 'the fit gate checks the reader’s answer and verdict form and the reserved negative words MISSED, MISFIT and CANNOT TELL'],
  ['agents/fit-reader.md', 'bin/lib/fit-store.ts', 'the prompt recorder checks the reader’s three-line prompt format', 'Fit hash: '],
  ['agents/fit-reader.md', 'bin/lib/fit.ts', 'the reader may use an absence quote for lines marked as absence by the rubric', '(absence)'],
  ['bin/lib/fit.ts', 'skills/research-teach/SKILL.md', 'the builder skips dispatch when the rubric needs no readers', 'readers: none needed'],
  ['bin/lib/lesson-format.ts', 'skills/research-teach/assets/quiz.js', 'the learner sees each quiz question and option before choosing an answer', 'item.q'],
  ['agents/fit-reader.md', 'skills/research-teach/SKILL.md', 'the build step supplies a three-line prompt for each fresh reader', 'Fit hash: '],
  ['bin/lib/fit-store.ts', 'skills/research-teach/SKILL.md', 'the build step supplies the prompt format checked by the hook', 'Fit hash: '],
  ['bin/lib/fit-store.ts', 'skills/research-teach/SKILL.md', 'the hooks check the qualified agent type the builder dispatches', 'research-vault:fit-reader'],
  ['hooks/fit-prompt.ts', 'hooks/hooks.json', 'the prompt hook consumes the Agent tool event', 'Agent'],
  ['hooks/fit-reply.ts', 'hooks/hooks.json', 'the reply hook consumes the handback tool and stop events', 'SubagentHandback'],
  ['bin/lib/fit-store.ts', 'docs/REFERENCE.md', 'the prompt and numbered reply records are documented', '.prompt.json'],
  ['bin/lib/fit-store.ts', 'docs/REFERENCE.md', 'the hooks document the oversized rubric diagnostic', 'too large'],
  ['bin/lib/fit-store.ts', 'test/fit-gate.test.mjs', 'the gate test checks the file limit marker in both hook records', 'too large'],
  ['bin/lib/resolve.ts', 'SECURITY.md', 'the per-user fit store uses the shared platform resolver and state override', 'XDG_STATE_HOME'],
  ['bin/lib/resolve.ts', 'docs/REFERENCE.md', 'the macOS and Windows fit stores use a sibling of the default vault', 'research-vault-state'],
  ['bin/lib/resolve.ts', 'test/resolve.test.mjs', 'the resolver test pins the macOS and Windows fit store paths', 'research-vault-state'],
  ['bin/lib/resolve.ts', 'test/resolve.test.mjs', 'the resolver test pins the Linux fit store path', /'\.local', 'state', 'research-vault'|\.local\/state\/research-vault\/fit/],
  ['bin/lib/fit.ts', 'skills/research-teach/SKILL.md', 'the build step fixes the page when the fit gate refuses a named character reference', 'unsupported named character reference'],
  ['bin/lib/fit.ts', 'docs/REFERENCE.md', 'the fit gate refusal for unsupported named character references is documented', 'unsupported named character reference'],
  ['bin/lib/fit.ts', 'test/fit-gate.test.mjs', 'the gate tests pin the refusals for unsupported named character references', 'unsupported named character reference'],
  ['bin/lib/fit.ts', 'test/fit-gate.test.mjs', 'the gate test pins the refusal for a line break in the printed rubric path', 'the rubric path contains a line break and cannot be used in a reader prompt'],
  ['bin/lib/fit.ts', 'test/fit-gate.test.mjs', 'the gate test pins the rubric output prefix', 'rubric: '],
  ['bin/lib/fit-store.ts', 'test/fit-gate.test.mjs', 'the gate test pins the rubric filename in the printed path', 'rubric.md'],
  ['bin/lib/fit.ts', 'test/fit-gate.test.mjs', 'the gate test pins the diagnostic for a reader reply with no answer lines', 'reader gave no answer lines'],
  ['bin/lib/fit.ts', 'test/fit-gate.test.mjs', 'the gate tests pin the quorum refusal and retry instruction', 'Dispatch one more fresh reader with the same three-line prompt and run gate fit again.'],
  ['bin/lib/fit.ts', 'docs/REFERENCE.md', 'the reference documents the reader classifications, quorum and finality of a MISFIT'],
  ['bin/lib/fit.ts', 'SECURITY.md', 'the security notes document how reader replies can reject a hash and how MISFIT closes it'],
  ['bin/lib/fit.ts', 'skills/research-teach/SKILL.md', 'the build step follows the quorum refusal instruction to dispatch another reader with the same prompt', 'valid positive'],
  ['bin/lib/fit.ts', 'test/fit-gate.test.mjs', 'the gate tests pin the changed or missing rubric refusal', 'the rubric file was changed or is missing'],
  ['bin/lib/fit.ts', 'test/fit-gate.test.mjs', 'the gate test pins the unanswered reader refusal', 'a reader has not replied yet'],
  ['bin/lib/fit.ts', 'test/fit-gate.test.mjs', 'the gate tests pin the refusal for a hash with a recorded MISFIT', 'this content was judged MISFIT'],
  ['bin/lib/fit-store.ts', 'test/fit-hooks.test.mjs', 'the hook tests check the stored rubric digest field', 'rubricSha256'],
  ['bin/lib/fit-store.ts', 'test/fit-hooks.test.mjs', 'the hook tests check the stored prompt time', 'recordedAt'],
  ['bin/lib/fit-store.ts', 'test/fit-gate.test.mjs', 'the gate test checks the 30-minute prompt expiry'],
  ['bin/lib/fit-store.ts', 'docs/REFERENCE.md', 'the fit gate documents the 30-minute prompt expiry'],
  ['bin/lib/files.ts', 'test/fit-gate.test.mjs', 'the gate tests pin the scratch folder name in the printed path and discovery', '.teach-fit'],
  ['bin/lib/files.ts', 'test/gate-precommit.test.mjs', 'the staged gate test pins the scratch folder name outside teaching workspaces', '.teach-fit'],
  ['bin/lib/files.ts', 'test/serve-file.test.mjs', 'the server test pins the scratch folder name in refused requests', '.teach-fit'],
  ['bin/lib/files.ts', 'test/teach-export.test.mjs', 'the export tests pin the scratch folder name and refuse lab scripts inside it', '.teach-fit'],
  ['bin/lib/files.ts', 'test/teach.test.mjs', 'the lint test pins the scratch folder name', '.teach-fit'],
  ['bin/lib/files.ts', 'skills/research-teach/SKILL.md', 'the build step gitignores the fit scratch folder', '.teach-fit'],
  ['bin/lib/files.ts', 'docs/REFERENCE.md', 'the printed rubric path names the fit scratch folder', '.teach-fit'],
  ['bin/lib/files.ts', 'SECURITY.md', 'the rubric is stored in the fit scratch folder', '.teach-fit'],
  ['bin/lib/lesson-format.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the fit gate counts quiz text when the lesson loads the quiz script'],
  ['bin/commands/gate.ts', 'docs/REFERENCE.md', 'the lesson fit status line and check mode are documented', 'none for the current content'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the finding for an unassigned non-review draft', 'LESSON_PATH_UNASSIGNED'],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the usage line includes the publish command', 'publish <workspace> <lesson id or number>'],
  ['tooling/d6-compare.mjs', 'package.json', 'the comparison refuses Node versions below the plugin floor', '24.12.0'],
  ['tooling/d6-compare.mjs', 'tooling/d6-tokens.mjs', 'the comparison uses Acorn token labels, comment kinds and original source ranges'],
  ['tooling/d6-compare.mjs', 'test/d6-compare.test.mjs', 'the tests pin the comparison line-break diagnostic and command exit statuses', 'line break changed between tokens'],
  ['tooling/d6-tokens.mjs', 'test/d6-compare.test.mjs', 'the tests pin Acorn token kinds, source spelling and half-open ranges'],
  ['tooling/d6-tokens.mjs', 'tooling/package.json', 'the token wrapper imports the pinned parser', 'acorn'],
  ['.github/workflows/ci.yml', 'test/workflow-config.test.mjs', 'the test job installs pinned tools before running the tests', 'npm ci --ignore-scripts'],
  ['tooling/package.json', 'AGENTS.md', 'contributors use the tooling package install command', 'npm ci --ignore-scripts'],
  ['tooling/lint.mjs', 'AGENTS.md', 'the development linter lives in tooling and uses the documented install command', 'npm ci --ignore-scripts'],
  ['tooling/lint.mjs', 'AGENTS.md', 'the development linter enforces the ban on suppression comments', 'comment that switches a check off'],
  ['tooling/.oxlintrc.json', 'AGENTS.md', 'the contributor instructions restate the -1, 0 and 1 exemptions and the permitted identifier styles', '-1, 0 and 1'],
  ['tooling/.oxlintrc.json', 'AGENTS.md', 'the contributor instructions restate the one-letter name exemptions', '`i`, `j` and `_`'],
  ['tooling/lint.mjs', 'tooling/.oxlintrc.json', 'the launcher selects the config and the config names the launcher'],
  ['tooling/lint.mjs', 'test/tooling.test.mjs', 'the launcher tests supply the tooling directory and check the refusals', 'RV_TOOLING_DIR'],
  ['tooling/lint.mjs', 'test/tooling.test.mjs', 'the fake Oxlint uses the entry point selected by the launcher', 'node_modules/oxlint/bin'],
  ['tooling/lint.mjs', 'test/tooling.test.mjs', 'the fake companion uses the platform package and binary layout', '@oxlint-tsgolint/'],
  ['tooling/lint.mjs', 'test/tooling.test.mjs', 'the refusal tests and source scan share the default folders, including mcp'],
  ['tooling/lint.mjs', 'test/tooling.test.mjs', 'the default selection propagates Oxlint failure when no files match'],
  ['tooling/lint.mjs', 'test/tooling.test.mjs', 'the missing-folder diagnostic is checked verbatim', 'Missing default lint folder:'],
  ['tooling/lint.mjs', 'test/tooling.test.mjs', 'the missing-companion diagnostic is checked verbatim', 'The type-aware linter has no package for'],
  ['tooling/lint.mjs', 'test/tooling.test.mjs', 'the suppression diagnostic is checked verbatim', 'a comment that switches a check off is not allowed'],
  ['tooling/pretypecheck.mjs', 'test/tooling.test.mjs', 'the missing-compiler install hint is checked verbatim', 'Run npm ci --ignore-scripts in tooling/ to install the TypeScript compiler.'],
  ['package.json', 'tooling/pretypecheck.mjs', 'the npm lifecycle check and the compiler command use the same entry point', 'node_modules/typescript/bin/tsc'],
  ['tooling/suppressions.mjs', 'test/tooling.test.mjs', 'the launcher tests independently require all five suppression markers',
    ["'eslint" + "-disable'", "'oxlint" + "-disable'", "'@ts" + "-ignore'", "'@ts" + "-expect-error'", "'@ts" + "-nocheck'"].join(', ')],
  ['tsconfig.json', 'tooling/lint.mjs', 'the compiler include globs and the default lint folders cover bin, hooks, mcp and scripts'],
  ['tooling/.oxlintrc.json', 'test/tooling.test.mjs', 'the tests pin the rule names, severities, assertion style, categories and override policy, and check number, identifier style and identifier length diagnostics'],
  ['tooling/.oxlintrc.json', 'test/tooling.test.mjs', 'the config test requires the linter to ignore ESLint disable directives', 'respectEslintDisableDirectives'],
  ['tooling/package-lock.json', 'test/tooling.test.mjs', 'the linter pin tests check locked versions and the companion peer minimum', 'oxlint-tsgolint'],
  ['tooling/.npmrc', 'test/tooling.test.mjs', 'the npm configuration guard checks that install scripts are disabled', 'ignore-scripts'],
  ['tooling/.npmrc', 'test/tooling.test.mjs', 'the npm configuration guard checks the minimum release age', 'min-release-age'],
  ['tooling/.npmrc', 'test/tooling.test.mjs', 'the npm configuration guard checks that versions are saved exactly', 'save-exact'],
  ['tooling/package.json', 'test/tooling.test.mjs', 'the tooling manifest guard checks exact dependency pins and their locked versions', 'devDependencies'],
  ['tooling/package.json', 'test/tooling.test.mjs', 'the tooling manifest guard checks that the package is private', 'private'],
  ['AGENTS.md', 'test/tooling.test.mjs', 'the root manifest and tracked lockfile guards enforce the contributor rules', 'the repository root keeps no dependency'],
  ['tsconfig.json', 'test/tooling.test.mjs', 'the migration guard pins the top-level keys, compiler options and included paths', 'erasableSyntaxOnly'],
  ['package.json', 'test/tooling.test.mjs', 'the script guards pin the two development tool commands'],
  ['package.json', 'test/tooling.test.mjs', 'the script guard pins the npm lifecycle hook for typecheck', 'pretypecheck'],
  ['scripts/deps.ts', 'test/tooling.test.mjs', 'the tooling import guard uses the import edge kind and paths', "'import'"],
  ['bin/lib/host-install.ts', 'test/tooling.test.mjs', 'the tooling exclusion guard checks the generated Codex payload', 'installationFiles'],
  ['bin/lib/terms.ts', 'test/terms.test.mjs', 'the stop-word guard pins every word in source order', 'verbatim'],
  ['bin/lib/args.ts', 'docs/REFERENCE.md', 'the strict-option error lines', 'unknown option --'],
  ['bin/lib/args.ts', 'docs/REFERENCE.md', 'the strict-option error lines', 'needs a value'],
  ['bin/lib/args.ts', 'docs/REFERENCE.md', 'the strict-option error lines', 'takes no value'],
  ['bin/lib/args.ts', 'docs/REFERENCE.md', 'the reference names each command option in its row or section'],
  ['bin/lib/args.ts', 'test/args.test.mjs', 'the strict-option error lines', 'unknown option --'],
  ['bin/lib/args.ts', 'test/args.test.mjs', 'the strict-option error lines', 'needs a value'],
  ['bin/lib/args.ts', 'test/args.test.mjs', 'the strict-option error lines', 'takes no value'],
  ['bin/lib/args.ts', 'test/args.test.mjs', 'the text reader error names the flag', 'textFlag: expected text for --'],
  ['bin/lib/args.ts', 'test/research-run.test.mjs', 'the command discovery error names the missing options table', 'no options table for'],
  ['bin/lib/args.ts', 'test/research-run.test.mjs', 'the strict-option error names the unknown option', 'unknown option --'],
  ['bin/lib/containment.ts', 'test/research-run.test.mjs', 'the tests pin the workspace containment error',
    'path is outside its workspace folder or cannot be resolved'],
  ['bin/lib/cast.ts', 'test/teach-cast.test.mjs', 'the parseCast refusal lines are checked verbatim', '(expected 2 or 3)'],
  ['bin/lib/cast.ts', 'test/teach-cast.test.mjs', 'the parseCast refusal lines are checked verbatim', ' is not [time, code, data]'],
  ['bin/lib/args.ts', 'test/gate.test.mjs', 'the strict-option error lines', 'needs a value'],
  ['bin/lib/args.ts', 'bin/commands/research.ts', 'the research options table and command name all four start flags',
    /(?=[\s\S]*\bquestion\b)(?=[\s\S]*\bslots\b)(?=[\s\S]*\bstore-text\b)[\s\S]*\blive-check\b/],
  ['bin/commands/research.ts', 'docs/REFERENCE.md', 'the help row and usage name the research forms and flags',
    /research start --question <text> --slots <n> --store-text <yes\\?\|no> --live-check <yes\\?\|no>[\s\S]*research cancel <run key> \[--vault <path>\]/],
  ['bin/lib/args.ts', 'docs/REFERENCE.md', 'the reference row names the research start flags',
    /(?=[\s\S]*\bquestion\b)(?=[\s\S]*\bslots\b)(?=[\s\S]*\bstore-text\b)[\s\S]*\blive-check\b/],
  ...['skills/research-orchestrate/workflow', 'skills/research-orchestrate/SKILL.md', 'commands/research.md'].map<Coupling>(file =>
    ['bin/lib/research-warning.ts', file, 'the fixed warning is copied verbatim', 'Unprotected web research.']),
  ['bin/lib/research-warning.ts', 'bin/lib/host-install.ts', 'the Codex adapter inserts the fixed warning', 'UNPROTECTED_RESEARCH_WARNING'],
  ['commands/research.md', 'bin/lib/host-install.ts', 'the Codex adapter redirects the research wrapper to the sequential steps', 'then follow the protected workflow'],
  ['skills/research-orchestrate/SKILL.md', 'bin/lib/host-install.ts', 'the Codex adapter replaces protected orchestration with the sequential steps', 'Unprotected mode'],
  ['skills/research-orchestrate/protected-workflow', 'skills/research-orchestrate/SKILL.md', 'the skill invokes the protected workflow and supplies its args', /pagesPerLane/],
  ['skills/research-orchestrate/protected-workflow', 'bin/lib/host-install.ts', 'the protected script ships in the Codex package without a generated skill reference'],
  ['bin/commands/research.ts', 'docs/REFERENCE.md', 'start returns the three plugin taxonomy lists as values', 'authorityBasis'],
  ['bin/commands/research.ts', 'skills/research-orchestrate/SKILL.md', 'the skill names the protected run lifecycle commands', /(?=[\s\S]*research start)(?=[\s\S]*research report)[\s\S]*research cancel/],
  ['bin/commands/research.ts', 'skills/research-orchestrate/protected-workflow', 'the reader task uses the values returned by start', 'authorityTier'],
  ...['page-reader', 'run-clerk', 'claim-judge', 'run-reviewer'].map<Coupling>(role =>
    [`agents/${role}.md`, 'skills/research-orchestrate/protected-workflow', 'the protected workflow dispatches this agent type', role]),
  ...['WebSearch', 'WebFetch'].map<Coupling>(tool =>
    ['agents/page-reader.md', 'skills/research-orchestrate/protected-workflow', 'the reader task names a permitted web tool', tool]),
  ...['run_step', 'hand_in', 'read_evidence'].map<Coupling>(tool =>
    ['bin/lib/desk.ts', 'skills/research-orchestrate/protected-workflow', 'a protected task names its Desk tool', tool]),
  ['bin/lib/research-step.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema copies STEP_STATUSES', 'lock-busy'],
  ['bin/lib/research-pages.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema copies PAGE_STATUSES', 'same-document'],
  ['bin/lib/research-pages.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema copies the page failure codes', 'invalid-address'],
  ['bin/lib/research-pages.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema copies the page fill codes', 'other-address'],
  ['bin/lib/research-plan-stage.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema copies PLAN_STATUSES', 'pending'],
  ['bin/lib/research-plan-stage.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema copies ITEM_KINDS', "'added'"],
  ['bin/lib/research-plan-stage.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema copies DRAFT_KINDS', "'synthesis'"],
  ['bin/lib/research-plan-stage.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema copies ITEM_CODES', 'citation-mismatch'],
  ['bin/lib/research-plan-stage.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema uses the lint code pattern and its fixed failure code', 'lint-failed'],
  ['bin/lib/research-review.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema copies REVIEW_STATUSES', 'passed'],
  ['bin/lib/research-review.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema copies REVIEW_REPAIR_CODES', 'reviewer-missing'],
  ['bin/lib/research-review.ts', 'skills/research-orchestrate/protected-workflow', 'the clerk schema copies FINDING_CODES and the reviewer task explains them', 'misquoted'],
  ['bin/lib/research-run.ts', 'skills/research-orchestrate/protected-workflow', 'the reader prompt describes the hand-in shape, text rules and limits', '262144'],
  ['bin/lib/research-proposal.ts', 'skills/research-orchestrate/protected-workflow', 'the judge prompt describes the proposal shape, text rules and limits', 'other-section'],
  ['bin/lib/research-evidence.ts', 'skills/research-orchestrate/protected-workflow', 'the judge and reviewer prompts use the evidence views and their paging arguments', 'next'],
  ['bin/lib/research-evidence.ts', 'skills/research-orchestrate/protected-workflow', 'the reviewer maps draft citations to list rows by sourceId', 'sourceId'],
  ['bin/lib/research-evidence.ts', 'skills/research-orchestrate/protected-workflow', 'the reviewer reads the cut mark on numbered evidence', 'cut: true'],
  ['bin/lib/quotes.ts', 'skills/research-orchestrate/protected-workflow', 'the judge describes normalized quote length and adjacent-line matching', 'four words and twenty characters'],
  ['bin/lib/citations.ts', 'skills/research-orchestrate/protected-workflow', 'the judge describes the citation check excluding fenced code blocks', 'code blocks'],
  ['bin/lib/research-plan.ts', 'skills/research-orchestrate/protected-workflow', 'the judge describes run-key refusal and the reviewer describes rendered source citations', 'Source: '],
  ['bin/lib/research-evidence.ts', 'docs/REFERENCE.md', 'the reference names the reviewer list key', 'sourceId'],
  ['bin/lib/research-evidence.ts', 'docs/REFERENCE.md', 'the reference names the cut mark on numbered evidence', 'cut: true'],
  ['bin/lib/ids.ts', 'skills/research-orchestrate/protected-workflow', 'the judge prompt restates the slug stopwords and six-word limit', /a[' ,]+an[' ,]+the[' ,]+of/],
  ['bin/lib/fetch-policy.ts', 'skills/research-orchestrate/protected-workflow', 'the reader prompt restates the public HTTPS address rules', /port (?:443|other than 443)/],
  ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'the research help row names the run record', 'run.json'],
  ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'the research help row names the slot files', 'slot-'],
  ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'the research help row names the cancellation marker', 'writes an empty `cancelled` marker'],
  ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'the research help row pins the run lifetime in minutes', /\b360\b/],
  ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'the research help row names temporary files that may be left by a killed process', '.desk-<id>.tmp'],
  ['bin/lib/desk.ts', 'docs/REFERENCE.md', 'the research help row names the optional Desk log environment variable', 'RESEARCH_VAULT_DESK_LOG'],
  ['bin/lib/desk.ts', 'docs/REFERENCE.md', 'the Desk log uses unknown for an unrecognized tool name', /params\.name : 'unknown'|tool name or `unknown`/],
  ['bin/lib/desk.ts', 'docs/REFERENCE.md', 'only dispatched tool calls reach Desk logging', 'tools/call'],
  ['vault-template/.gitignore', 'docs/REFERENCE.md', 'the research help row names the run folder ignored by the vault template', '.research-tasks/'],
  ['bin/lib/research-run.ts', 'vault-template/.gitignore', 'the vault template ignores the folder holding the research run records', '.research-tasks'],
  ['bin/research-vault.ts', 'test/smoke.test.mjs', 'the smoke tests pin research in the usage line', /\|research(?=`|\\n)/],
  ['bin/lib/desk.ts', '.mcp.json', 'the MCP initialize name matches the configured server name', /['"]desk['"]/],
  ['bin/lib/desk.ts', 'agents/run-reviewer.md', 'the run reviewer names its two Desk tools', /(?=[\s\S]*read_evidence)[\s\S]*hand_in/],
  ['.mcp.json', 'agents/run-reviewer.md', 'the run reviewer tool names include the configured Desk server name', 'desk'],
  ['.claude-plugin/plugin.json', 'agents/run-reviewer.md', 'the run reviewer tool names include the plugin name', 'research-vault'],
  ['agents/run-reviewer.md', 'test/desk.test.mjs', 'the tests pin the run reviewer tool list and CLAUDE.md omission',
    /mcp__plugin_research-vault_desk__read_evidence[\s\S]*omitClaudeMd: true/],
  ['agents/run-reviewer.md', 'docs/REFERENCE.md', 'the research command names the run reviewer agent', 'run-reviewer'],
  ['bin/lib/gate.ts', 'agents/run-reviewer.md', 'the installed agent supplies the accepted reviewer hash'],
  ['bin/lib/gate.ts', 'docs/REFERENCE.md', 'gate status recognizes the installed run reviewer hash', 'run-reviewer.md'],
  ['bin/lib/gate.ts', 'test/research-review.test.mjs', 'the tests pin the old and new reviewer hashes', 'run-reviewer.md'],
  ['bin/lib/gate.ts', 'bin/lib/research-review.ts', 'the review step records and finds a passing row for the same bytes', "'PASS'"],
  ['bin/lib/research-review.ts', 'test/research-review.test.mjs', 'the pass row records this exact prefix before the run key', 'research run '],
  ['bin/lib/gate.ts', 'docs/REFERENCE.md', 'run review rows carry a dedicated run field', /(?:\.run\b|`run` field)/],
  ['bin/lib/gate.ts', 'test/gate.test.mjs', 'by-unit gate coverage includes the installed run reviewer', 'run-reviewer.md'],
  ['bin/lib/gate.ts', 'test/gate-precommit.test.mjs', 'the staged gate accepts the installed run reviewer', 'run-reviewer.md'],
  ['bin/lib/research-review.ts', 'test/host-install.test.mjs', 'the installed Codex payload ships the review stage'],
  ['agents/run-reviewer.md', 'test/host-install.test.mjs', 'Codex ships the policy file without generating an agent'],
  ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'start prints the fourth ticket in tickets.reviewer', 'tickets.reviewer'],
  ['bin/lib/research-run.ts', 'test/research-review.test.mjs', 'the tests pin the fourth ticket and its stored hash', 'tickets.reviewer'],
  ['bin/lib/research-run.ts', 'bin/lib/desk.ts', 'the v role sends its hand-in to the verdict handler', "'v'"],
  ['bin/lib/research-run.ts', 'bin/lib/research-evidence.ts', 'the v role reads reviewer evidence', "'v'"],
  ['bin/lib/desk.ts', 'bin/lib/research-evidence.ts', 'the input schema and evidence parser share the reviewer views and arguments',
    /(?=[\s\S]*['"]draft['"])(?=[\s\S]*['"]vault['"])[\s\S]*['"]entry['"]/],
  ['bin/lib/desk.ts', 'test/desk.test.mjs', 'the schema guard pins the new evidence views',
    /(?=[\s\S]*['"]draft['"])(?=[\s\S]*['"]vault['"])[\s\S]*['"]entry['"]/],
  ...['review.json', 'review-result.json'].flatMap(literal => ['docs/REFERENCE.md', 'test/research-review.test.mjs'].map<Coupling>(endpoint =>
    ['bin/lib/research-review.ts', endpoint, 'the review stores a hand-in or final result under this name', literal])),
  ...['review-evidence-count.json', 'review-handles.json'].map<Coupling>(literal =>
    ['bin/lib/research-evidence.ts', 'docs/REFERENCE.md', 'reviewer evidence stores separate counters and issued handles', literal]),
  ...['bad-verdict', 'finding-count', 'bad-entry', 'bad-line', 'input-changed', 'exceeds-evidence', 'contradicted-listed', 'contradicted-vault', 'misquoted']
    .map<Coupling>(literal => ['bin/lib/research-review.ts', 'docs/REFERENCE.md', 'the review exposes a fixed refusal or finding code', literal]),
  ['bin/lib/research-plan-stage.ts', 'bin/lib/capture-operation.ts', 'plan entry hashes are taken from the capture receipt fingerprints', 'fingerprint'],
  ['bin/lib/research-plan-stage.ts', 'test/research-plan-stage.test.mjs', 'the completed result stores capture hashes and contributing IDs', 'contributing'],
  ['bin/lib/research-step.ts', 'test/research-review.test.mjs', 'the retry test interrupts after the ledger append', 'after-review-row'],
  ['bin/lib/research-step.ts', 'test/research-review.test.mjs', 'the report test identifies the live claim and its release marker',
    /(?=[\s\S]*step-lease-)[\s\S]*step-release-/],
  ['bin/lib/writer-lock.ts', 'test/research-review.test.mjs', 'the report fixture tests the run claim without the writer lock', 'writer.lock'],
  ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'report uses the unfinished status while the step has work', 'unfinished'],
  ['bin/lib/research-step.ts', 'bin/lib/research-review.ts', 'only a pending review has work', "'pending'"],
  ...['docs/REFERENCE.md', 'test/research-review.test.mjs'].map<Coupling>(endpoint =>
    ['bin/lib/research-review.ts', endpoint, 'the review answer exposes the same statuses and missing-reviewer code',
      /(?=[\s\S]*\bpending\b)(?=[\s\S]*\bpassed\b)(?=[\s\S]*\bfailed\b)(?=[\s\S]*needs-repair)[\s\S]*reviewer-missing/]),
  ['bin/lib/research-review.ts', 'test/research-plan-stage.test.mjs', 'a plan answer before review gives the none status', "status: 'none', findings: []"],
  ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the report marks shortened synthesis text', 'cut: true'],
  ['bin/lib/research-step.ts', 'bin/commands/research.ts', 'report returns the fixed no-run reason to the command'],
  ['bin/commands/research.ts', 'docs/REFERENCE.md', 'the report subcommand names its arguments', 'research report <run key> [--vault <path>]'],
  ['bin/commands/research.ts', 'test/research-review.test.mjs', 'command tests pin the research report subcommand',
    /['"]report['"]/],
  ['bin/lib/args.ts', 'bin/commands/research.ts', 'report parse errors get the same fixed refusal as command argument errors', 'refused: bad-arguments'],
  ['bin/lib/desk.ts', 'agents/page-reader.md', 'the page reader names the hand_in tool that Desk serves', 'hand_in'],
  ['bin/lib/desk.ts', 'agents/claim-judge.md', 'the claim judge names the read_evidence and hand_in tools that Desk serves', /(?=[\s\S]*read_evidence)[\s\S]*hand_in/],
  ['bin/lib/desk.ts', 'agents/run-clerk.md', 'the run clerk names the run_step tool that Desk serves', 'run_step'],
  ...['README.md', 'skills/research-orchestrate/SKILL.md'].flatMap<Coupling>(endpoint => [
    ['agents/run-clerk.md', endpoint, 'the permission guidance names the run clerk tool', 'mcp__plugin_research-vault_desk__run_step'],
    ['agents/page-reader.md', endpoint, 'the permission guidance names the page reader tools',
      /(?=[\s\S]*mcp__plugin_research-vault_desk__hand_in)(?=[\s\S]*\bWebFetch\b)[\s\S]*\bWebSearch\b/],
    ['agents/claim-judge.md', endpoint, 'the permission guidance names the claim judge tools',
      /(?=[\s\S]*mcp__plugin_research-vault_desk__read_evidence)[\s\S]*mcp__plugin_research-vault_desk__hand_in/],
    ['agents/run-reviewer.md', endpoint, 'the permission guidance names the run reviewer tools',
      /(?=[\s\S]*mcp__plugin_research-vault_desk__read_evidence)[\s\S]*mcp__plugin_research-vault_desk__hand_in/],
  ]),
  ['.mcp.json', 'agents/page-reader.md', 'the page reader tool name includes the configured Desk server name', 'desk'],
  ['.mcp.json', 'agents/claim-judge.md', 'the claim judge tool names include the configured Desk server name', 'desk'],
  ['.mcp.json', 'agents/run-clerk.md', 'the run clerk tool name includes the configured Desk server name', 'desk'],
  ['.claude-plugin/plugin.json', 'agents/page-reader.md', 'the page reader tool name includes the plugin name', 'research-vault'],
  ['.claude-plugin/plugin.json', 'agents/claim-judge.md', 'the claim judge tool names include the plugin name', 'research-vault'],
  ['.claude-plugin/plugin.json', 'agents/run-clerk.md', 'the run clerk tool name includes the plugin name', 'research-vault'],
  ['.claude-plugin/plugin.json', 'hooks/pre-web.ts', 'the pre-web bypass qualifies the page reader with the plugin name', 'research-vault'],
  ['hooks/pre-web.ts', 'agents/page-reader.md', 'the pre-web bypass uses the qualified name of the page reader', 'page-reader'],
  ['hooks/pre-web.ts', 'test/preweb.test.mjs', 'the pre-web tests pin the qualified agent name and the unchanged output', 'research-vault:page-reader'],
  ['.mcp.json', 'test/desk.test.mjs', 'the process test pins and starts the MCP registration', '${CLAUDE_PLUGIN_ROOT}/mcp/desk.mjs'],
  ['agents/page-reader.md', 'test/desk.test.mjs', 'the tests pin the page reader tool list and CLAUDE.md omission',
    /mcp__plugin_research-vault_desk__hand_in[\s\S]*omitClaudeMd: true/],
  ['agents/claim-judge.md', 'test/desk.test.mjs', 'the tests pin the claim judge tool list and CLAUDE.md omission',
    /mcp__plugin_research-vault_desk__read_evidence[\s\S]*omitClaudeMd: true/],
  ['agents/run-clerk.md', 'test/desk.test.mjs', 'the tests pin the run clerk tool list and CLAUDE.md omission',
    /mcp__plugin_research-vault_desk__run_step[\s\S]*omitClaudeMd: true/],
  ['mcp/desk.mjs', 'test/entry-functions.test.mjs', 'the process tests start the Desk launcher and invoke its TypeScript entry'],
  ['mcp/desk.ts', 'test/desk.test.mjs', 'the process test pins the log failure diagnostic', 'desk: could not append to the log'],
  ['bin/lib/desk.ts', 'test/desk.test.mjs', 'the tests pin the protocol, schemas, replies, log field names and line limit', '1048576'],
  ['bin/lib/desk.ts', 'test/desk.test.mjs', 'the Desk tests pin the fixed internal error', "message: 'internal error'"],
  ['bin/lib/desk.ts', 'test/research-run.test.mjs', 'the research tests pin the fixed internal error', "message: 'internal error'"],
  ['bin/lib/desk.ts', 'test/desk.test.mjs', 'the Desk tests pin the prefix of the unavailable-tool reply', 'refused: '],
  ['bin/lib/desk.ts', 'test/research-run.test.mjs', 'the tests pin the unknown-tool refusal', 'unknown-tool'],
  ['bin/lib/desk.ts', 'test/research-run.test.mjs', 'the tests pin the argument refusal before ticket checking', 'bad-arguments'],
  ['bin/lib/research-run.ts', 'test/desk.test.mjs', 'the Desk tests pin the run, slot and cancellation file names', 'run.json'],
  ['bin/lib/research-run.ts', 'test/research-run.test.mjs', 'the research tests pin the run and slot names, lifetime, stored format and ticket and result refusals', 'run.json'],
  ['bin/lib/research-run.ts', 'test/desk.test.mjs', 'the tests pin slot file publication, replay and refusal behavior', /slot-[\s\S]*already-used/],
  ['bin/lib/research-run.ts', 'test/research-run.test.mjs', 'the tests pin slot names', 'slot-'],
  ['bin/lib/desk.ts', 'test/desk.test.mjs', 'the Desk tests pin the accepted hand-in reply', 'accepted: hand_in'],
  ['bin/lib/desk.ts', 'test/research-run.test.mjs', 'the research tests pin the accepted hand-in reply', 'accepted: hand_in'],
  ['test/desk.test.mjs', 'test/research-run.test.mjs', 'both tests pin the same accepted hand-in reply', 'accepted: hand_in'],
  ...['no-ticket', 'bad-ticket', 'wrong-tool', 'expired', 'too-large', 'unknown-field', 'missing-field',
    'wrong-type', 'too-long', 'empty', 'too-many-pages', 'too-many-claims', 'bad-text', 'already-used', 'slot-closed']
    .map<Coupling>((reason: string) =>
      ['bin/lib/research-run.ts', 'test/research-run.test.mjs', 'the tests pin the refusal reason ' + reason, "'" + reason + "'"]),
  ['bin/lib/research-run.ts', 'test/research-run.test.mjs', 'the tests pin the result shape refusal prefix', 'bad-result '],
  ['bin/lib/research-run.ts', 'test/research-run.test.mjs', 'the tests pin the cancellation refusal', "reason: 'cancelled'"],
  ['bin/lib/research-run.ts', 'test/desk.test.mjs', 'the Desk tests pin the bad-ticket refusal', 'bad-ticket'],
  ['bin/lib/research-run.ts', 'test/desk.test.mjs', 'the Desk tests pin the cancellation refusal', "reason: 'cancelled'"],
  ['bin/lib/research-run.ts', 'test/desk.test.mjs', 'the cleanup failure test checks the name of the remaining temporary file', '.desk-'],
  ['bin/commands/research.ts', 'test/research-run.test.mjs', 'the tests pin the research start options and cancel form',
    /(?=[\s\S]*--question)(?=[\s\S]*--slots)(?=[\s\S]*--store-text)[\s\S]*--live-check/],
  ['bin/lib/args.ts', 'test/args.test.mjs', 'the argument guard exercises all research start flags',
    /(?=[\s\S]*\bquestion\b)(?=[\s\S]*\bslots\b)(?=[\s\S]*\bstore-text\b)[\s\S]*\blive-check\b/],
  ['bin/lib/args.ts', 'test/research-run.test.mjs', 'the argv tests use the research-only slot flag to check command discovery', /\bslots\b/],
  ['bin/research-vault.ts', 'test/research-run.test.mjs', 'the removed desk command uses the general unknown-command diagnostic and the new usage', 'unknown command: '],
  ['test/resolver-tripwire.mjs', 'test/research-run.test.mjs', 'the malformed and empty ticket tests leave no resolver or path-access marker'],
  ['bin/commands/research.ts', 'test/host-install.test.mjs', 'the Codex payload ships the new command instead of the old desk command'],
  ['bin/lib/research-run.ts', 'test/host-install.test.mjs', 'the Codex payload ships the run library'],
  ['test/resolver-tripwire.mjs', 'test/desk.test.mjs', 'the at-rest test checks the tripwire filesystem marker', 'path-accessed'],
  ['test/resolver-tripwire.mjs', 'test/preweb.test.mjs', 'the pre-web bypass test checks the tripwire filesystem marker', 'path-accessed'],
  ['test/helpers.mjs', 'test/desk.test.mjs', 'the at-rest test checks that the network tripwire only recorded its load', 'loaded'],
  ...['complete', 'more', 'waiting', 'lock-busy', 'captured', 'reused', 'same-document', 'failed', 'pending',
    'policy-refused', 'invalid-address', 'blocked', 'invalid-value', 'id-taken', 'filled', 'not-stored',
    'other-address', 'refused', 'unreachable', 'budget'].flatMap<Coupling>(code => [
      ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the reference states the sources-step result contract', code],
      ['bin/lib/research-step.ts', 'test/research-step.test.mjs', 'the tests pin the sources-step result contract', `'${code}'`],
    ]),
  ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the reference names the capture error code', '`error`'],
  ['bin/lib/research-step.ts', 'test/research-step.test.mjs', 'the tests pin the capture error code', "'error'"],
  ...['quotesChecked', 'quotesFound', 'sameAs', 'sameDocument', 'sourceId', 'fetch-count.json'].flatMap<Coupling>(literal => [
    ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the reference states the sources-step result contract', literal],
    ['bin/lib/research-step.ts', 'test/research-step.test.mjs', 'the tests pin the sources-step result contract', literal],
  ]),
  ...['ambiguous'].map<Coupling>(code =>
    ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the reference states the sources-step result contract', code]),
  ...['progress-', 'step-lease-', 'step-release-'].flatMap<Coupling>(prefix => [
    ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the reference names the run files the step writes', prefix],
    ['bin/lib/research-step.ts', 'test/research-step.test.mjs', 'the tests pin the name of the run file', prefix],
  ]),
  ...['kept', 'version-floating', 'no-text', 'too-large'].map<Coupling>(literal =>
    ['bin/lib/research-pages.ts', 'docs/REFERENCE.md', 'the page row accepts this sources-step fill code', literal]),
  ...["'kept'", 'no-text', 'page-', 'quotes-'].map<Coupling>(literal =>
    ['bin/lib/research-pages.ts', 'test/research-step.test.mjs', 'the tests pin a stored source row code or file', literal]),
  ...['page-', 'quotes-'].map<Coupling>(literal =>
    ['bin/lib/research-pages.ts', 'docs/REFERENCE.md', 'the reference names the final source row or quote file', literal]),
  ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'the reference names the single-line character classes', String.raw`[\p{Cc}\p{Zl}\p{Zp}]`],
  ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'the reference names the step ticket cancellation refusal',
    '`wrong-tool`, `cancelled`, `expired` and `bad-arguments`.'],
  ...['no-ticket', 'bad-ticket', 'wrong-tool', "'cancelled'", 'expired'].map<Coupling>(literal =>
    ['bin/lib/research-run.ts', 'test/research-step.test.mjs', 'the step tests pin the shared ticket refusal', literal]),
  ...['no-ticket', 'bad-ticket', 'wrong-tool', 'expired'].map<Coupling>(literal =>
    ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'the reference names the step ticket refusal', literal]),
  ['bin/lib/research-run.ts', 'test/research-step.test.mjs', 'the step tests pin the slot format or refusal slot-', 'slot-'],
  ['bin/lib/research-run.ts', 'test/research-step.test.mjs', 'the step tests pin the slot format or refusal slot-closed', 'slot-closed'],
  ['bin/lib/research-run.ts', 'test/research-step.test.mjs', 'the step tests pin the slot format or refusal given-up', 'given-up'],
  ['bin/lib/research-run.ts', 'bin/lib/research-step.ts', 'exclusive give-up markers have the slot reader kind', 'given-up'],
  ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'the reference names the slot kind', 'given-up'],
  ['bin/lib/desk.ts', 'test/research-step.test.mjs', 'the desk step tests pin giveUp', 'giveUp'],
  ['bin/lib/desk.ts', 'test/research-step.test.mjs', 'the desk step tests pin run_step', 'run_step'],
  ['bin/lib/desk.ts', 'test/research-step.test.mjs', 'the desk step tests pin bad-arguments', 'bad-arguments'],
  ['bin/lib/desk.ts', 'test/research-step.test.mjs', 'the desk step tests pin internal error', 'internal error'],
  ['bin/lib/desk.ts', 'test/research-step.test.mjs', 'the desk step tests pin accepted: hand_in', 'accepted: hand_in'],
  ['bin/lib/desk.ts', 'test/research-step.test.mjs', 'the desk step tests pin refused: ', 'refused: '],
  ['bin/lib/desk.ts', 'test/desk.test.mjs', 'the tools list test pins the optional give-up argument', 'giveUp'],
  ['bin/lib/research-run.ts', 'test/desk.test.mjs', 'the tools list test pins the maximum slot number', 'At most 8 reader slots'],
  ['bin/lib/desk.ts', 'test/desk.test.mjs', 'the tools list test pins the give-up uniqueness requirement', 'uniqueItems'],
  ['bin/lib/desk.ts', 'docs/REFERENCE.md', 'the reference names the desk tool or shape refusal run_step', 'run_step'],
  ['bin/lib/desk.ts', 'docs/REFERENCE.md', 'the reference names the desk tool or shape refusal bad-arguments', 'bad-arguments'],
  ['bin/commands/research.ts', 'docs/REFERENCE.md', 'the reference pins the step command, flag or input bound --give-up', '--give-up'],
  ['bin/commands/research.ts', 'docs/REFERENCE.md', 'the reference pins the step command, flag or input bound research step', 'research step'],
  ['bin/commands/research.ts', 'docs/REFERENCE.md', 'the reference pins the step ticket limit', 'one stdin line up to 256 bytes'],
  ['bin/commands/research.ts', 'test/research-step.test.mjs', 'the process test pins the ticket limit before end of input', '256 bytes'],
  ['bin/commands/research.ts', 'test/research-step.test.mjs', 'the step process tests pin --give-up', '--give-up'],
  ['bin/commands/research.ts', 'test/research-step.test.mjs', 'the step process tests pin internal error', 'internal error'],
  ['bin/commands/research.ts', 'test/research-step.test.mjs', 'the step process tests pin refused: ', 'refused: '],
  ['bin/lib/args.ts', 'bin/research-vault.ts', 'step option parse errors use a fixed refusal', 'research-step'],
  ['bin/research-vault.ts', 'test/research-step.test.mjs', 'the step process test pins the fixed parse refusal', 'refused: bad-arguments'],
  ['bin/lib/args.ts', 'bin/commands/research.ts', 'the command reads the step option registered by the parser', 'give-up'],
  ['bin/lib/research-step.ts', 'bin/lib/capture-entry.ts', 'a source retries the occupied id diagnostic', 'id taken:'],
  ['bin/lib/research-step.ts', 'bin/lib/capture-entry.ts', 'a capture blocklist diagnostic maps to a fixed code', 'blocked source:'],
  ['bin/lib/research-step.ts', 'bin/lib/validate.ts', 'a controlled value diagnostic maps to a fixed code', 'unknown '],
  ['bin/lib/research-step.ts', 'bin/lib/quotes.ts', 'a stored-only quote check treats missing stored text as no match', 'network access is off: this source holds no stored text'],
  ['bin/lib/research-pages.ts', 'bin/lib/fill.ts', 'the page list drops a version using the fill library floating set', 'FLOATING'],
  ['bin/lib/research-pages.ts', 'skills/research-orchestrate/workflow', 'the address and same-document rules follow the workflow', 'maybeSameAs'],
  ['bin/lib/research-pages.ts', 'test/research-pages.test.mjs', 'the page-list test pins the same-document mark', 'maybeSameAs'],
  ['bin/lib/research-step.ts', 'bin/lib/quotes.ts', 'the sources step supplies matches prepared before it reacquires the writer lock', 'preparedPage'],
  ['bin/lib/research-step.ts', 'bin/lib/fill.ts', 'the sources step supplies text prepared before it reacquires the writer lock', 'preparedText'],
  ['bin/lib/research-step.ts', 'bin/lib/fill.ts', 'a fill cleanup hook runs before storage', 'cleanText'],
  ['bin/lib/research-step.ts', 'bin/lib/fill.ts', 'the step handles the fill result unreachable', 'unreachable'],
  ['bin/lib/research-step.ts', 'bin/lib/fill.ts', 'the step handles the fill result refused', "'refused'"],
  ['bin/lib/research-step.ts', 'bin/lib/fill.ts', 'the step handles the fill result filled', "'filled'"],
  ['bin/lib/research-step.ts', 'bin/lib/fill.ts', 'the step handles the fill result discarded', 'discarded'],
  ['bin/lib/fetch-policy.ts', 'docs/REFERENCE.md', 'the reference pins the fetch policy code or limit invalid-address', 'invalid-address'],
  ['bin/lib/fetch-policy.ts', 'test/fetch-policy.test.mjs', 'the policy test pins invalid-address', 'invalid-address'],
  ['bin/lib/fetch-policy.ts', 'docs/REFERENCE.md', 'the reference pins the fetch policy code or limit policy-refused', 'policy-refused'],
  ['bin/lib/fetch-policy.ts', 'test/fetch-policy.test.mjs', 'the policy test pins policy-refused', 'policy-refused'],
  ['bin/lib/fetch-policy.ts', 'docs/REFERENCE.md', 'the reference pins the fetch policy URL limit', 'The limit is 2048 URL characters'],
  ['bin/lib/fetch-policy.ts', 'test/fetch-policy.test.mjs', 'the test pins the URL character limit', 'The limit is 2048 URL characters'],
  ['bin/lib/fetch-policy.ts', 'bin/lib/research-run.ts', 'the fetch policy and hand-in use the same URL character limit', 'The limit is 2048 URL characters'],
  ['bin/lib/fetch-policy.ts', 'docs/REFERENCE.md', 'the reference pins the allowed explicit HTTPS port', 'explicit HTTPS port 443'],
  ['bin/lib/fetch-policy.ts', 'test/fetch-policy.test.mjs', 'the test pins the allowed explicit HTTPS port', 'explicit HTTPS port 443'],
  ...['quote-not-found', 'bad-proposal-file', 'receipt-io', 'input-changed', 'manifest-io', 'artifact-io',
    'incomplete', 'citation-mismatch', 'invalid-value', 'id-taken', 'lint-failed'].flatMap(literal =>
    ['docs/REFERENCE.md', 'test/research-plan-stage.test.mjs'].map<Coupling>(endpoint =>
      ['bin/lib/research-plan-stage.ts', endpoint, 'the plan reports this fixed item or lint code', literal])),
  ...['LOCK_BUSY', 'RECEIPT_IO', 'INPUT_CHANGED', 'MANIFEST_IO', 'ARTIFACT_IO'].flatMap(literal =>
    ['docs/REFERENCE.md', 'bin/lib/capture-operation.ts'].map<Coupling>(endpoint =>
      ['bin/lib/research-plan-stage.ts', endpoint, 'the step maps this batch operation error', literal])),
  ...['plan-1.json', 'plan-progress-1.json'].flatMap(literal =>
    ['docs/REFERENCE.md', 'test/research-plan-stage.test.mjs'].map<Coupling>(endpoint =>
      ['bin/lib/research-plan-stage.ts', endpoint, 'the plan stage names the input or progress file', literal])),
  ['bin/lib/research-plan-stage.ts', 'docs/REFERENCE.md', 'the capture lock records the plan operation ID', '<run key>-plan-<k>'],
  ['bin/lib/research-plan-stage.ts', 'test/research-plan-stage.test.mjs', 'the batch operation ID includes the run key and plan slot', 'run-abcdef012345-plan-1'],
  ...['docs/REFERENCE.md', 'test/research-plan-stage.test.mjs'].map<Coupling>(endpoint =>
    ['bin/lib/research-proposal.ts', endpoint, 'the step records the result in a numbered file', 'plan-result-1.json']),
  ...['after-plan-file', 'after-plan-capture', 'after-plan-result'].map<Coupling>(literal =>
    ['bin/lib/research-plan-stage.ts', 'test/research-plan-stage.test.mjs', 'the tests stop and resume at a named plan event', literal]),
  ...['## Answer', '## What the pages say', '## Recommendation', '## Entries of this run']
    .flatMap(literal => ['docs/REFERENCE.md', 'test/research-plan-stage.test.mjs'].map<Coupling>(endpoint =>
      ['bin/lib/research-plan.ts', endpoint, 'the emitted body structure', literal])),
  ['bin/lib/research-plan.ts', 'docs/REFERENCE.md', 'quotations end with a source citation line', 'Source: <source ID>'],
  ['bin/lib/research-plan.ts', 'test/research-plan-stage.test.mjs', 'quotations end with a source citation line', 'Source: 2025-12-01-first-source'],
  ['bin/lib/research-plan.ts', 'docs/REFERENCE.md', 'the emitted topic limit', 'at most 8 topics'],
  ['bin/lib/stored-body.ts', 'docs/REFERENCE.md', 'the source heading, fence form and line placement', 'at least three backticks'],
  ['bin/lib/stored-body.ts', 'SECURITY.md', 'source heading escaping and a fence longer than every backtick run'],
  ['bin/lib/stored-body.ts', 'CHANGELOG.md', 'the literal source heading and fence placement'],
  ['bin/lib/stored-body.ts', 'bin/lib/quotes.ts', 'a line of backticks normalizes to an empty line and breaks an adjacent quote span'],
  ...['test/stored-body.test.mjs', 'test/batch.test.mjs', 'test/fill.test.mjs', 'test/research-review.test.mjs', 'test/research-plan.test.mjs']
    .map<Coupling>(endpoint => ['bin/lib/stored-body.ts', endpoint, 'literal expectations pin the fence form or heading escaping']),
  ['bin/lib/gate.ts', 'docs/REFERENCE.md', 'the body floor counts the trimmed body after the first title heading', '200'],
  ['bin/lib/fill.ts', 'docs/REFERENCE.md', 'the extracted text byte limit after carriage return removal'],
  ['bin/lib/capture-operation.ts', 'docs/REFERENCE.md', 'replay compares prepared bytes and rechecks reused source bodies'],
  ['bin/lib/capture-operation.ts', 'test/capture-operation.test.mjs', 'the old rendered body and its fingerprint exercise replay across the fence change'],
  ['bin/lib/research-plan.ts', 'bin/lib/capture-entry.ts', 'capture and the scanner use the same body heading and layout', '# ${'],
  ['bin/lib/research-plan.ts', 'bin/lib/research-plan-stage.ts', 'a body mismatch becomes a fixed item code', 'citation-mismatch'],
  ['bin/lib/research-plan.ts', 'test/research-plan-stage.test.mjs', 'the plan uses the code-owned verification actor', 'research-orchestrate'],
  ['bin/lib/research-plan.ts', 'bin/lib/research-step.ts', 'plan and source verification rows share the fixed actor', 'research-orchestrate'],
  ['bin/lib/research-plan.ts', 'docs/REFERENCE.md', 'the plan uses the code-owned verification actor', 'research-orchestrate'],
  ...['title 200', 'summary 300'].map<Coupling>(literal =>
    ['bin/lib/research-proposal.ts', 'test/research-plan-stage.test.mjs', 'accepted field lengths round-trip through capture', literal]),
  ...['none', 'pending', 'complete', 'refused', 'needs-repair', 'added', 'question', 'note', 'synthesis', 'plan']
    .flatMap(literal => [
      ['bin/lib/research-plan-stage.ts', 'test/research-plan-stage.test.mjs', 'the plan answer exposes a fixed status or item kind', "'" + literal + "'"],
      ['bin/lib/research-plan-stage.ts', 'docs/REFERENCE.md', 'the plan answer documents a fixed status or item kind', literal],
    ] satisfies Coupling[]),
  ...['quote-matched', "'inconclusive'"].map<Coupling>(literal =>
    ['bin/lib/quotes.ts', 'test/research-plan-stage.test.mjs', 'added quotes inherit the stored quote verification row', literal]),
  ...['step-lease-', 'step-release-'].map<Coupling>(literal =>
    ['bin/lib/research-step.ts', 'test/research-plan-stage.test.mjs', 'the plan uses the original step claim files', literal]),
  ...['page-', 'quotes-', 'same-document'].map<Coupling>(literal =>
    ['bin/lib/research-pages.ts', 'test/research-plan-stage.test.mjs', 'the plan uses stored page rows and quote evidence', literal]),
  ['bin/lib/writer-lock.ts', 'test/research-plan-stage.test.mjs', 'the plan retry tests hold the vault writer lock', 'writer.lock'],
  ['bin/lib/research-proposal.ts', 'test/research-plan-stage.test.mjs', 'the plan starts from a numbered proposal file', 'proposal-1.json'],
  ['bin/lib/research-proposal.ts', 'test/research-plan-stage.test.mjs', 'a successful final plan closes judge hand-in', 'slot-closed'],
  ['bin/lib/capture-operation.ts', 'test/research-plan-stage.test.mjs', 'the capture tests inspect the partial operation phase', "'needs-repair'"],
  ...['before-lock', 'artifact'].map<Coupling>(literal =>
    ['bin/lib/capture-operation.ts', 'test/research-plan-stage.test.mjs', 'the stage injects a fault at this capture event', "'" + literal + "'"]),
  ['bin/lib/writer-lock.ts', 'test/research-plan-stage.test.mjs', 'the stage tests inspect capture receipts and the writer lock', "'.capture-operations'"],
  ['bin/lib/capture-operation.ts', 'test/research-plan-stage.test.mjs', 'the replay tests compare the immutable operation inputs', 'inputDigest'],
  ['bin/lib/research-plan.ts', 'test/research-plan-stage.test.mjs', 'the question state is open', "state: 'open'"],
  ['bin/lib/research-plan-stage.ts', 'test/research-step.test.mjs', 'the sources-only tests pin the absent plan status', "'none'"],
  ['bin/lib/research-plan-stage.ts', 'bin/lib/quotes.ts', 'a stored-only quote check handles a source without stored text', 'network access is off: this source holds no stored text'],
  ['bin/lib/research-plan-stage.ts', 'bin/lib/capture-operation.ts', 'the operation reports partial publication', 'recoveryStateCreated'],
  ['bin/lib/research-plan-stage.ts', 'bin/lib/validate.ts', 'the batch error identifies a controlled value', ' (allowed: '],
  ['bin/lib/research-plan-stage.ts', 'bin/lib/research-proposal.ts', 'the hand-in looks for the numbered plan result', 'planResultFile'],
  ...['unresolved reference: ', 'ambiguous reference: ', 'reference disappeared or became ambiguous:'].map<Coupling>(literal =>
    ['bin/lib/research-plan-stage.ts', 'bin/lib/capture-operation.ts', 'capture identifies a changed reference', literal]),
  ['bin/lib/research-plan-stage.ts', 'bin/lib/capture-operation.ts', 'the plan handles a failure during capture reconciliation', 'reconciliation'],
  ['bin/lib/research-plan.ts', 'test/host-install.test.mjs', 'the installed Codex payload ships the plan builder', 'bin/lib/research-plan.ts'],
  ['bin/lib/research-plan-stage.ts', 'test/host-install.test.mjs', 'the installed Codex payload ships the plan stage', 'bin/lib/research-plan-stage.ts'],
  ...['WARN_SYNTHESIS_MONOLITHIC', 'WARN_SYNTHESIS_NO_NOTE_COVERAGE', 'WARN_TOPIC_ALIAS'].map<Coupling>(literal =>
    ['bin/lib/lintrules.ts', 'test/research-plan-stage.test.mjs', 'the plan reports the lint rule code', literal]),
  ...['U+FEFF', 'U+FFFE', 'U+FFFF'].flatMap(literal => ['docs/REFERENCE.md', 'test/research-proposal.test.mjs', 'test/research-run.test.mjs'].map<Coupling>(endpoint =>
    ['bin/lib/research-run.ts', endpoint, 'frontmatter text refuses this YAML character', literal])),
  ['bin/lib/research-run.ts', 'bin/lib/research-proposal.ts', 'reader and judge hand-ins refuse invalid YAML characters', 'YAML_NONCHARACTER'],
  ['bin/lib/research-run.ts', 'bin/lib/research-plan-stage.ts', 'start and plan creation check the same question forms', 'hasProhibitedFrontmatter'],
  ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'reader lists have an item length limit', 'at most 64 code points'],
  ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'reader lists use the shared YAML scalar check', 'hasYamlScalarForm'],
  ['bin/lib/research-run.ts', 'test/research-run.test.mjs', 'invalid reader list values receive the fixed refusal reason', 'bad-text'],
  ['bin/lib/capture-entry.ts', 'docs/REFERENCE.md', 'capture applies topic aliases to plan topics', 'topic_aliases'],
  ...['null, ~, true, false, yes, no, on, off, y, n, .inf, -.inf, +.inf, .nan', 'a-f A-F x X o O b B _ . , : + -', '`<<` and `=`']
    .map<Coupling>(literal => ['bin/lib/research-run.ts', 'docs/REFERENCE.md', 'frontmatter text refuses the specified words and number alphabet', literal]),
  ['bin/lib/research-run.ts', 'test/research-run.test.mjs', 'start refuses invalid frontmatter before writing a run', 'contains a prohibited frontmatter form'],
  ['bin/commands/research.ts', 'CHANGELOG.md', 'the research step processes judge proposals', 'research step'],
  ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the reference names the writer lock wait', 'up to 5 seconds'],
  ['bin/lib/fetch-policy.ts', 'bin/lib/research-step.ts', 'the step maps the fetch policy code invalid-address', 'invalid-address'],
  ['bin/lib/fetch-policy.ts', 'bin/lib/research-step.ts', 'the step maps the fetch policy code policy-refused', 'policy-refused'],
  ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the reference names the run fetch limit', 'charge 64 fetches'],
  ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the reference names the step time limit', 'starts no new page after 240 seconds'],
  ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the reference names the writer lock poll interval', 'every 100 milliseconds'],
  ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the reference names the run claim lifetime', 'A claim expires after 10 minutes'],
  ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the step lock records the sources operation ID', '<run key>-sources'],
  ['bin/lib/research-step.ts', 'docs/REFERENCE.md', 'the research command reference names the verification row by_id',
    "'research-orchestrate'"],
  ['bin/lib/research-step.ts', 'test/research-step.test.mjs', 'the tests control elapsed time with the step clock', 'monotonicNow'],
  ...['after-claim-read', 'before-write-lock', 'waiting-for-writer-lock'].map<Coupling>(point =>
    ['bin/lib/research-step.ts', 'test/research-step.test.mjs', 'the tests use the lock and claim event points', point]),
  ['bin/lib/research-step.ts', 'test/research-step.test.mjs', 'the step tests pin after-capture-write', 'after-capture-write'],
  ['bin/lib/research-step.ts', 'test/research-step.test.mjs', 'the step tests pin after-fill-write', 'after-fill-write'],
  ['bin/lib/research-step.ts', 'test/research-step.test.mjs', 'the step tests pin after-quotes-write', 'after-quotes-write'],
  ['bin/lib/research-step.ts', 'test/research-step.test.mjs', 'the step tests pin research-orchestrate', 'research-orchestrate'],
  ...['docs/REFERENCE.md', 'test/research-step.test.mjs', 'test/writer-lock.test.mjs', 'test/capture-operation.test.mjs']
    .flatMap(endpoint => ['.capture-operations', 'writer.lock', 'owner.json'].map<Coupling>(literal =>
      ['bin/lib/writer-lock.ts', endpoint, 'the vault writer lock layout', literal])),
  ...['mkdir', 'path'].map<Coupling>(stage =>
    ['bin/lib/writer-lock.ts', 'test/writer-lock.test.mjs', 'the writer lock refusal stage', `'${stage}'`]),
  ...["'quote-matched'", "'inconclusive'", "'confirmed'", "'body'", "'page'", 'foundIn']
    .map<Coupling>(literal => ['bin/lib/quotes.ts', 'test/research-step.test.mjs', 'the tests pin the inherited quote evidence', literal]),
  ['bin/lib/quotes.ts', 'test/research-step.test.mjs', 'the test pins the inherited reason for an unfound quote',
    'not on one line or over adjacent lines of the stored text or of the fetched page'],
  ['bin/lib/research-step.ts', 'bin/lib/quotes.ts', 'the step handles a source id that quote checking refuses', 'not a source entry of this vault: '],
  ['bin/lib/research-run.ts', 'test/research-run.test.mjs', 'the missing-vault tests pin the step ticket refusals', 'no-ticket'],
  ['bin/lib/research-run.ts', 'test/research-run.test.mjs', 'the missing-vault tests pin the step ticket refusals', 'bad-ticket'],
  ['bin/lib/research-run.ts', 'test/research-step.test.mjs', 'the test pins refusal of a saved invalid slot', 'invalid research slot file'],
  ...['docs/REFERENCE.md', 'test/research-run.test.mjs'].flatMap(endpoint =>
    ['tickets.judge', 'ticketSha256'].map<Coupling>(literal =>
      ['bin/lib/research-run.ts', endpoint, 'the judge ticket and its stored hash use these names', literal])),
  ['bin/lib/research-run.ts', 'test/research-evidence.test.mjs', 'the fixture uses the run folder', '.research-tasks'],
  ['bin/lib/research-run.ts', 'test/research-evidence.test.mjs', 'evidence checks the saved run record', 'run.json'],
  ['bin/lib/research-run.ts', 'test/research-evidence.test.mjs', 'the judge record test pins its hash field', 'ticketSha256'],
  ...['no-ticket', 'bad-ticket', 'wrong-tool', "'cancelled'", 'expired'].map<Coupling>(literal =>
    ['bin/lib/research-run.ts', 'test/research-evidence.test.mjs', 'evidence exercises the shared ticket refusal', literal]),
  ['bin/lib/research-run.ts', 'test/desk.test.mjs', 'the log sink tests exercise a valid step ticket on the evidence tool', 'wrong-tool'],
  ...['test/research-evidence.test.mjs', 'docs/REFERENCE.md'].flatMap(endpoint =>
    ['read_evidence', 'bad-arguments', 'internal error', 'refused: '].map<Coupling>(literal =>
      ['bin/lib/desk.ts', endpoint, 'the Desk evidence tool or its fixed response', literal])),
  ...['test/research-proposal.test.mjs', 'docs/REFERENCE.md'].flatMap(endpoint =>
    ['too-large', 'bad-proposal ', 'unknown-field', 'missing-field', 'wrong-type', 'too-long', 'too-many',
      'bad-text', 'forbidden-text', 'bad-verdict', 'bad-ref', 'bad-page', 'no-support', 'invalid-value', 'duplicate-title',
      'bad-position', 'already-used', 'no-proposal-left', 'slot-closed', 'three proposals', '262144 UTF-8 bytes',
      'title 200', 'summary 300', 'question 600', 'claim 600', 'p 2000', 'quote 1200', 'code 4000',
      'up to 8 added claims', 'up to 12 notes', 'up to 12 questions', 'up to 16 references',
      '1 to 40 note blocks', '0 to 20 question blocks', '1 to 20 list items', '1 to 20 answer blocks',
      '0 to 60 evidence blocks', '0 to 20 recommendation blocks',
      'resultSha256', "'empty'", "'says-more'", 'interpretive', "kind: 'proposal'"]
      .map<Coupling>(literal => ['bin/lib/research-proposal.ts', endpoint, 'the judge proposal contract', literal])),
  ['bin/lib/research-proposal.ts', 'skills/research-orchestrate/protected-workflow', 'the judge task lists the permitted code fence languages',
    'text plaintext js javascript ts typescript jsx tsx json jsonc yaml yml toml ini xml html css scss sh bash zsh shell console powershell python py ruby rb go rust rs java kotlin swift c cpp c++ csharp cs php sql diff markdown md dockerfile makefile lua r perl haskell elixir erlang scala zig graphql proto'],
  ['bin/lib/research-run.ts', 'skills/research-orchestrate/protected-workflow', 'the reader task describes the decimal subject version exception', '22.6.0'],
  ['bin/lib/research-proposal.ts', 'test/research-proposal.test.mjs', 'a judge proposal requires a finished sources step', "'not-ready'"],
  ['bin/lib/research-proposal.ts', 'docs/REFERENCE.md', 'a judge proposal requires a finished sources step',
    'refused: not-ready'],
  ['bin/lib/research-proposal.ts', 'test/research-proposal.test.mjs', 'the proposal fixture drops a claim without a quote',
    "verdict: 'dropped', reason: 'not-found'"],
  ['bin/lib/research-proposal.ts', 'test/research-proposal.test.mjs', 'the proposal fixture uses the other verdict reason',
    "verdict: 'dropped', reason: 'other'"],
  ...["'not-found', 'other-section'", "'not-relevant', 'other'", "'verified', 'cut', 'dropped'", "'complete', 'refused', 'needs-repair'"]
    .map<Coupling>(literal => ['bin/lib/research-proposal.ts', 'docs/REFERENCE.md', 'the proposal reference pins the allowed values', literal]),
  ...['complete', 'refused', 'needs-repair'].map<Coupling>(status =>
    ['bin/lib/research-proposal.ts', 'test/research-proposal.test.mjs', 'the proposal tests pin the plan status', "'" + status + "'"]),
  ...['other-section', 'version-history', 'quoted-comment', 'several-subjects',
    'not-relevant', 'primary-rollup'].map<Coupling>(literal =>
    ['bin/lib/research-proposal.ts', 'docs/REFERENCE.md', 'the proposal reference pins its file names or allowed values', literal]),
  ...['proposal-<k>.json', 'plan-result-<k>.json'].map<Coupling>(literal =>
    ['bin/lib/research-proposal.ts', 'docs/REFERENCE.md', 'the proposal and plan result use numbered files', literal]),
  ...['proposal-1.json', 'plan-result-1.json'].map<Coupling>(literal =>
    ['bin/lib/research-proposal.ts', 'test/research-proposal.test.mjs', 'the proposal and plan result use numbered files', literal]),
  ...['bad-proposal ', 'unknown-field'].map<Coupling>(literal =>
    ['bin/lib/research-proposal.ts', 'test/research-evidence.test.mjs', 'judge hand-in refuses the reader result shape', literal]),
  ...['hand_in', 'accepted: hand_in', 'internal error', 'refused: '].flatMap(literal =>
    ['test/research-proposal.test.mjs', 'docs/REFERENCE.md'].map<Coupling>(endpoint =>
      ['bin/lib/desk.ts', endpoint, 'Desk serves the proposal tool and its fixed responses', literal])),
  ...['RESEARCH_VAULT_DESK_LOG', 'bad-arguments', '-32603'].map<Coupling>(literal =>
    ['bin/lib/desk.ts', 'test/research-proposal.test.mjs', 'the proposal tests pin the log or tool argument contract', literal]),
  ...['wrong-tool', 'bad-ticket', "'cancelled'", 'expired', 'bad-result unknown-field', 'run.json', '.research-tasks']
    .map<Coupling>(literal => ['bin/lib/research-run.ts', 'test/research-proposal.test.mjs',
      'the proposal tests pin the shared ticket and reader contracts', literal]),
  ['bin/lib/research-pages.ts', 'test/research-proposal.test.mjs', 'the proposal tests remove a run quote file', 'quotes-<i>.json'],
  ['bin/lib/research-step.ts', 'bin/lib/research-proposal.ts', 'the proposal reads whether the sources step found a quote', 'quote.found'],
  ['bin/lib/ids.ts', 'bin/lib/research-proposal.ts', 'proposal titles use the ordinary slug without its no-word fallback', 'hashEmpty'],
  ['bin/lib/citations.ts', 'bin/lib/research-run.ts', 'reader and judge prose use the citation ID pattern', 'ID_RE'],
  ['bin/lib/projectconfig.ts', 'test/research-proposal.test.mjs', 'the proposal tests use the vault taxonomy binding', 'taxonomy_extensions'],
  ['bin/lib/research-proposal.ts', 'test/host-install.test.mjs', 'the installed Codex payload ships the proposal library', 'bin/lib/research-proposal.ts'],
  ['bin/lib/desk.ts', 'test/research-evidence.test.mjs', 'the evidence tests enable the Desk log', 'RESEARCH_VAULT_DESK_LOG'],
  ['bin/lib/desk.ts', 'test/research-evidence.test.mjs', 'the evidence fixture checks the accepted reader hand-in response', 'accepted: hand_in'],
  ['bin/lib/desk.ts', 'test/desk.test.mjs', 'the tools list test pins the evidence tool name', 'read_evidence'],
  ['bin/lib/desk.ts', 'test/desk.test.mjs', 'the tools list test pins the evidence view enum', "'list', 'page', 'text', 'search'"],
  ['bin/lib/desk.ts', 'test/desk.test.mjs', 'the tools list test pins the required evidence fields', "'ticket', 'view'"],
  ['bin/lib/desk.ts', 'test/desk.test.mjs', 'the Unicode log test pins refusal of the unknown tool', 'unknown-tool'],
  ...['test/research-evidence.test.mjs', 'docs/REFERENCE.md'].flatMap(endpoint =>
    ['evidence-count.json', 'call-limit', 'no-source', 'no-text', 'cut: true'].map<Coupling>(literal =>
      ['bin/lib/research-evidence.ts', endpoint, 'the evidence limit, counter or refusal', literal])),
  ['bin/lib/research-evidence.ts', 'test/research-evidence.test.mjs', 'evidence requires a finished sources step', "'not-ready'"],
  ['bin/lib/research-evidence.ts', 'docs/REFERENCE.md', 'evidence requires a finished sources step',
    '`expired`, `not-ready`, `call-limit`'],
  ['bin/lib/research-evidence.ts', 'test/research-evidence.test.mjs', 'evidence checks the requested page and view bounds', 'bad-arguments'],
  ['bin/lib/research-evidence.ts', 'test/research-evidence.test.mjs', 'a source whose file access is denied has no readable text', 'EACCES'],
  ['bin/lib/research-evidence.ts', 'docs/REFERENCE.md', 'the reference describes the counter race', 'Overlapping calls can lose counts.'],
  ...['test/research-evidence.test.mjs', 'docs/REFERENCE.md'].flatMap(endpoint =>
    ['300 evidence calls', '48000 UTF-8 bytes', '2000 code points per line', 'default 100 lines', '500 code points per line',
      '50 hits', '1 to 200 lines', '1 to 8 single-line strings', '1 to 64 code points']
      .map<Coupling>(literal => ['bin/lib/research-evidence.ts', endpoint, 'the evidence input, reply or call bounds', literal])),
  ...['test/research-step.test.mjs', 'test/research-evidence.test.mjs', 'docs/REFERENCE.md'].map<Coupling>(endpoint =>
    ['bin/lib/research-step.ts', endpoint, 'the stored quote evidence caps matching lines', 'first 50 matching line numbers']),
  ...['test/research-evidence.test.mjs', 'docs/REFERENCE.md'].flatMap(endpoint =>
    ['page-<i>.json', 'quotes-<i>.json'].map<Coupling>(literal =>
      ['bin/lib/research-pages.ts', endpoint, 'the final page row or quote evidence uses this generated filename', literal])),
  ...["'policy-refused'", "'captured'", "'reused'",
    "'failed'", "'same-document'", "'filled'", "'kept'", "'not-stored'", 'after-capture-write'].map<Coupling>(literal =>
    [literal === "'kept'" ? 'bin/lib/research-pages.ts' : 'bin/lib/research-step.ts', 'test/research-evidence.test.mjs',
      'evidence tests pin the final page row, quote file or interruption point', literal]),
  ['bin/lib/quotes.ts', 'test/research-evidence.test.mjs', 'the evidence tests pin the quote location field', 'foundIn'],
  ...['not on one line or over adjacent lines of the stored text', 'not on one line or over adjacent lines of the fetched page',
    'a quote is one whole sentence of four words and twenty characters or more', 'blocked source: ', 'page unreachable: ',
    'no fetchable source_url', 'source_url is not https', 'the page gave no text'].map<Coupling>(literal =>
    ['bin/lib/quotes.ts', 'bin/lib/research-evidence.ts', 'Desk maps the quote checker’s diagnostic prefix to a fixed reason', literal]),
  ['bin/lib/research-step.ts', 'bin/lib/research-evidence.ts', 'Desk maps the step’s saved reason for missing stored text', 'source holds no stored text'],
  ['bin/lib/research-evidence.ts', 'docs/REFERENCE.md', 'the evidence page lists the fixed not-found reason',
    "`'not-found'`, `'too-short'`"],
  ['bin/lib/research-evidence.ts', 'docs/REFERENCE.md', 'the evidence page lists the fallback reason',
    "`'blocked'` or `'other'`"],
  ...["'too-short'", "'no-stored-text'", "'page-unreachable'", "'blocked'"].map<Coupling>(literal =>
    ['bin/lib/research-evidence.ts', 'docs/REFERENCE.md', 'the reference lists the fixed reasons for an unfound quote', literal]),
  ['bin/lib/research-evidence.ts', 'test/research-evidence.test.mjs', 'the unknown saved quote reason maps to a fixed word', "'other'"],
  ['bin/lib/fsutil.ts', 'bin/lib/research-evidence.ts', 'evidence uses the entry reader’s parse phase to detect all malformed entries', "'ENTRY_PARSE'"],
  ['bin/lib/projectconfig.ts', 'test/research-evidence.test.mjs', 'the vault selection check observes the ancestor binding', '.research-vault.json'],
  ...['config.json', 'trusted-bindings.json'].map<Coupling>(literal =>
    ['bin/lib/trust.ts', 'test/research-evidence.test.mjs', 'the vault selection check observes the user configuration and binding trust record', literal]),
  ...['schema/taxonomy.json', 'schema/frontmatter.schema.json'].map<Coupling>(literal =>
    ['bin/lib/schema.ts', 'test/research-evidence.test.mjs', 'the evidence and vault selection check permit the bundled schemas', literal]),
  ['bin/lib/fsutil.ts', 'test/research-evidence.test.mjs', 'the read allowlist permits the temporary counter file', '.rv-atomic-'],
  ...['.capture-operations', 'writer.lock', 'owner.json'].map<Coupling>(literal =>
    ['bin/lib/writer-lock.ts', 'test/research-evidence.test.mjs', 'the evidence tests hold the vault writer lock', literal]),
  ['bin/lib/research-step.ts', 'test/research-evidence.test.mjs', 'the evidence test sets up a held lease', 'step-lease-'],
  ['bin/lib/research-pages.ts', 'test/research-pages.test.mjs', 'the differential test preserves the original page normalization and same-document selection', 'page.maybeSameAs = '],
  ['bin/lib/ssrfguard.ts', 'test/research-step.test.mjs', 'the evidence test pins the saved address refusal',
    'refused private/non-public address '],
  ...["'blocked'", "'page-unreachable'"].map<Coupling>(literal =>
    ['bin/lib/research-evidence.ts', 'test/research-step.test.mjs', 'the live quote tests pin the fixed reasons for a block or fetch refusal', literal]),
  ['bin/lib/quotes.ts', 'bin/lib/research-evidence.ts', 'a live fetch failure after a stored miss uses this separator',
    "STORED_MISS_SEPARATOR = '; '"],
  ['bin/lib/research-step.ts', 'test/research-step.test.mjs', 'capture recovery uses the version only with a subject name', 'subjectName'],
  ...['061C', '200E', '200F', '202A', '202E', '2066', '2069', 'E0000', 'E007F'].map<Coupling>(literal =>
    ['bin/lib/hidden-characters.ts', 'docs/REFERENCE.md', 'the reference names the characters removed before storage', literal]),
  ...['061C', '200E', '200F', '202A', '202E', '2066', '2069', 'E0000'].map<Coupling>(literal =>
    ['bin/lib/hidden-characters.ts', 'test/hidden-characters.test.mjs', 'the cleaner tests name the removed characters', literal]),
  ['bin/lib/writer-lock.ts', 'bin/lib/capture-operation.ts', 'the shared lock reports an owner document', 'owner.json'],
  ['bin/lib/hidden-characters.ts', 'test/hidden-characters.test.mjs', 'the cleaner keeps the emoji flag base', '\\u{1F3F4}'],
  ['bin/lib/hidden-characters.ts', 'test/hidden-characters.test.mjs', 'the cleaner recognizes the tag terminator', '\\u{E007F}'],
  ['bin/lib/screen.ts', 'test/screen.test.mjs', "screenText's cut mark is quoted in the expected values", '\\u2026'],
  ['bin/lib/screen.ts', 'test/sessionstart.test.mjs', 'the workspace brief tests pin the default cut length and quote its ellipsis', '\\u2026'],
  ['bin/lib/screen.ts', 'test/sessionstart.test.mjs', 'the workspace name test quotes the marker following a screened name', ' [name screened]'],
  ['bin/lib/screen.ts', 'bin/research-vault.ts', 'the CLI error splitter copies the line ends from BREAK_RE, groups CRLF and leaves tabs within lines', '\\n\\v\\f\\r\\u0085\\u2028\\u2029'],
  ['bin/lib/screen.ts', 'bin/commands/capture.ts', 'the capture defaults warning splitter copies the line ends from BREAK_RE, groups CRLF and leaves tabs within lines before joining the screened lines with the CLI error indent', '\\n\\v\\f\\r\\u0085\\u2028\\u2029'],
  ['bin/lib/containment.ts', 'test/containment.test.mjs', 'the display path tests quote the marker following a JSON path', ' [path escaped]'],
  ['bin/lib/containment.ts', 'test/capture.test.mjs', 'the created-line tests quote the marker following a JSON path', ' [path escaped]'],
  ['bin/lib/containment.ts', 'test/sessionstart.test.mjs', 'the session summary and reviewer tests quote the marker following a JSON path', ' [path escaped]'],
  ['bin/lib/containment.ts', 'docs/REFERENCE.md', 'the session summary documentation quotes the marker following a JSON path', ' [path escaped]'],
  ['bin/lib/containment.ts', 'test/teach.test.mjs', 'the teach diagnostics quote the marker following a JSON path', ' [path escaped]'],
  ['bin/lib/containment.ts', 'test/teach-export.test.mjs', 'the output destination diagnostics quote the marker following a JSON path', ' [path escaped]'],
  ['bin/lib/containment.ts', 'test/teach-serve.test.mjs', 'the serving line quotes the marker following a JSON path', ' [path escaped]'],
  ['bin/lib/containment.ts', 'skills/research-orchestrate/workflow', 'the Write step decodes a created path printed as a JSON string with the marker', ' [path escaped]'],
  ['bin/lib/screen.ts', 'skills/research-claims-gate/SKILL.md', 'the marker following a quoted unit or file name', ' [name screened]'],
  ['bin/lib/screen.ts', 'docs/REFERENCE.md', 'the marker following a quoted unit or file name', ' [name screened]'],
  ['bin/lib/gate.ts', 'skills/research-claims-gate/SKILL.md', 'residual and loaded-script unit names and review scope', 'script:'],
  ['bin/lib/gate.ts', 'docs/REFERENCE.md', 'residual, repeated-block and loaded-script unit contract', '`rest`'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'repeated block lint code for lessons and reference pages', 'LESSON_BLOCK_REPEATED'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'repeated block lint code', 'LESSON_BLOCK_REPEATED'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'extra quiz script lint code for lessons and reference pages', 'LESSON_QUIZ_SCRIPT_EXTRA'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'extra quiz script lint code', 'LESSON_QUIZ_SCRIPT_EXTRA'],
  ['bin/commands/init.ts', 'README.md', 'environment hint is printed only when later discovery would not find the initialized vault', 'RESEARCH_VAULT_PATH'],
  ['bin/commands/init.ts', 'commands/research-init.md', 'environment hint is printed only when later discovery would not find the initialized vault', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/fsutil.ts', 'vault-template/.gitignore', 'Random atomic-write leftovers use .rv-atomic-*.tmp', '.rv-atomic-'],
  ['bin/lib/validate.ts', 'schema/frontmatter.schema.json', 'collection containers, edge members and verification row maps validated at the entry boundary', 'verifications'],
  ['bin/lib/validate.ts', 'test/schema.test.mjs', 'the source_url string diagnostic is asserted verbatim', 'source_url'],
  ['bin/lib/validate.ts', 'test/fill.test.mjs', 'the fill refusal includes the source_url string diagnostic verbatim', 'source_url'],
  ['bin/lib/resolve.ts', 'test/vault-root-type.test.mjs', 'the source scan confines the VaultRoot predicate to the resolver', 'VaultRoot'],
  ['bin/lib/embed.ts', 'test/acknowledged-egress-type.test.mjs', 'the source scan confines the AcknowledgedEgress predicate to the embedding module', 'AcknowledgedEgress'],
  ['bin/lib/ids.ts', 'test/entry-id-type.test.mjs', 'the source scan confines the EntryId predicate to the ids module', 'EntryId'],
  ['bin/lib/screen.ts', 'test/screened-line-type.test.mjs', 'the source scan confines the ScreenedLine predicate to the screen module', 'ScreenedLine'],
  ['bin/lib/indexview.ts', 'test/indexview.test.mjs', 'the direct index tests pin the generated header and row format', 'Generated, derived view'],
  ['bin/lib/obsidianview.ts', 'test/obsidian.test.mjs', 'the entry note tests pin the YAML tag format and the note and map title lines', 'tags:'],
  ['bin/lib/obsidianview.ts', 'test/obsidian.test.mjs', 'the seeded graph test pins the RGB values and query order', '0xe74c3c'],
  ['bin/lib/obsidianview.ts', 'schema/taxonomy.json', 'entry type tags use the artifact type vocabulary', 'artifact_type'],
  ['bin/lib/obsidianview.ts', 'docs/REFERENCE.md', 'the Obsidian command documents the entry tag families', 'volatility/'],
  ['bin/lib/resolve.ts', 'README.md', 'acknowledgement permits the bound vault anywhere', /research-vault(?:\.mjs"?)? trust/],
  ['bin/lib/resolve.ts', 'SECURITY.md', 'acknowledgement permits the bound vault anywhere', 'research-vault trust'],
  ['bin/lib/resolve.ts', 'docs/REFERENCE.md', 'acknowledgement permits the bound vault anywhere', 'research-vault trust'],
  ['bin/lib/resolve.ts', 'docs/ADOPTING.md', 'acknowledgement permits the bound vault anywhere', /research-vault(?:\.mjs"?)? trust/],
  ['bin/lib/resolve.ts', 'docs/CODEX.md', 'acknowledgement permits the bound vault anywhere', /research-vault(?:\.mjs"?)? trust/],
  ['bin/lib/resolve.ts', 'commands/research-init.md', 'acknowledgement permits the bound vault anywhere', /research-vault(?:\.mjs"?)? trust/],
  ['bin/lib/resolve.ts', 'skills/research-teach/SKILL.md', 'acknowledgement permits the bound vault anywhere', /research-vault(?:\.mjs"?)? trust/],
  ['bin/lib/resolve.ts', 'skills/research-orchestrate/SKILL.md', 'acknowledgement permits the bound vault anywhere', /research-vault(?:\.mjs"?)? trust/],
  ['bin/lib/resolve.ts', 'skills/research-vault-usage/SKILL.md', 'acknowledgement permits the bound vault anywhere', /research-vault(?:\.mjs"?)? trust/],
  ['bin/lib/resolve.ts', 'test/resolve.test.mjs', 'refusal offers project acknowledgement', 'Run research-vault trust in that project to approve the binding.'],
  ['bin/lib/resolve.ts', 'test/gate-precommit.test.mjs', 'staged gate preserves the acknowledgement remedy', 'Run research-vault trust in that project to approve the binding.'],
  ['hooks/session-start.ts', 'test/sessionstart.test.mjs', 'the tests pin the summary and reviewer lines and the workspace brief format and task summary limit', '--plugin-dir '],
  ['hooks/session-start.ts', 'test/resolve.test.mjs', 'acknowledged binding summary identifies the selected vault and project origin'],
  ['hooks/session-start.ts', 'test/codex-hooks.test.mjs', 'Codex preserves the summary path and origin'],
  ['hooks/session-start.ts', 'docs/REFERENCE.md', 'session summary format and four origin words'],
  ['bin/lib/trust.ts', 'SECURITY.md', 'acknowledgement storage and byte matching limits', 'trusted-bindings.json'],
  ['bin/lib/projectconfig.ts', 'SECURITY.md', 'binding lookup requires a regular file of at most 1 MiB', /^const PROJECT_CONFIG_MAX_BYTES = MIB;[\s\S]*?notRegular: `invalid \$\{PROJECT_CONFIG_FILENAME\}: must be a regular file`|^Binding lookup by the hooks and by every command except `trust` reads a `\.research-vault\.json` only when it is a regular file of at most 1 MiB\. A link at that name whose target exists, a folder, a FIFO or a device is refused, and lookup does not go on to a binding higher up\.$/m],
  ['bin/lib/trust.ts', 'test/preweb.test.mjs', 'a config record alone does not make a vault', 'trusted-bindings.json'],
  ['hooks/codex.ts', 'test/codex-hooks.test.mjs', 'Dependencies invokes the script in hook mode', '--hook'],
  ['hooks/session-start.mjs', 'test/entry-functions.test.mjs', 'the launcher calls the exported entry point', /\bmain\(\);/],
  ['hooks/session-start.mjs', 'test/launcher.test.mjs', 'the hook launcher calls the floor check with the cache enabled before importing the hook'],
  ['hooks/session-start.ts', 'test/launcher.test.mjs', 'the launcher tests pin the vault summary', 'research-vault:'],
  ['hooks/pre-web.mjs', 'test/entry-functions.test.mjs', 'the launcher calls the exported entry point', /\bmain\(\);/],
  ['hooks/pre-web.mjs', 'test/launcher.test.mjs', 'the hook launcher calls the floor check with the cache enabled before importing the hook'],
  ['hooks/pre-web.ts', 'test/launcher.test.mjs', 'the launcher tests pin the matching query context', 'Vault entries matching this query:'],
  ['hooks/post-tool-use.mjs', 'test/entry-functions.test.mjs', 'the launcher calls the exported entry point', /\bmain\(\);/],
  ['hooks/post-tool-use.mjs', 'test/launcher.test.mjs', 'the hook launcher calls the floor check with the cache enabled before importing the hook'],
  ['hooks/post-tool-use.ts', 'test/launcher.test.mjs', 'the launcher tests pin the vault fix context', 'lint --fix changed'],
  ['hooks/fit-prompt.mjs', 'test/launcher.test.mjs', 'the hook launcher calls the floor check with the cache enabled before importing the hook'],
  ['hooks/fit-reply.mjs', 'test/launcher.test.mjs', 'the hook launcher calls the floor check with the cache enabled before importing the hook'],
  ['hooks/stop-gate.mjs', 'test/entry-functions.test.mjs', 'the launcher calls the exported entry point', /\bmain\(\);/],
  ['hooks/stop-gate.mjs', 'test/launcher.test.mjs', 'the hook launcher calls the floor check with the cache enabled before importing the hook'],
  ['hooks/stop-gate.ts', 'test/launcher.test.mjs', 'the launcher tests pin the blocking reason', 'Gated drafts changed without a claims verdict for their current content:'],
  ['hooks/codex.mjs', 'test/entry-functions.test.mjs', 'the launcher calls the exported entry point', /\bmain\(\);/],
  ['hooks/codex.mjs', 'test/launcher.test.mjs', 'the hook launcher calls the floor check with the cache enabled before importing the adapter'],
  ['hooks/codex.ts', 'test/launcher.test.mjs', 'the launcher tests pin the no-edited-paths notice', 'research-vault: no edited paths supplied; run lint/check explicitly.'],
  ['scripts/deps.mjs', 'test/entry-functions.test.mjs', 'the launcher calls the exported entry point', /\bmain\(\);/],
  ['bin/commands/trust.ts', 'test/trust.test.mjs', 'linked-folder alternate vault label and fixed notice are asserted', 'Binding-folder vault: '],
  ['bin/commands/trust.ts', 'docs/REFERENCE.md', 'found-folder and real-folder vault labels and linked-folder notice', 'Linked folder: vault locations differ depending on the path.'],
  ['bin/commands/trust.ts', 'test/trust.test.mjs', 'binding display pieces and reconstruction use fixed prefixes and a 76-character total line limit', '76'],
  ['bin/commands/trust.ts', 'docs/REFERENCE.md', 'network-like vault values skip real-location lookup', 'Vault location was not looked up.'],
  ['bin/commands/trust.ts', 'test/trust.test.mjs', 'network-like vault lookup notice is asserted verbatim', 'Vault location was not looked up.'],
  ['bin/commands/trust.ts', 'bin/lib/resolve.ts', 'two leading slash or backslash characters must not trigger network or device real-location lookup', 'vault'],
  ['bin/commands/trust.ts', 'docs/REFERENCE.md', 'trust display escapes non-ASCII and backslashes and wraps lines including prefixes at 76 characters', '76'],
  ['bin/commands/trust.ts', 'test/trust.test.mjs', 'non-object JSON refusal is asserted verbatim', 'binding JSON must be an object'],
  ['bin/commands/trust.ts', 'test/trust.test.mjs', 'UTF-8 refusal is asserted verbatim', 'binding must be valid UTF-8'],
  ['bin/lib/trust.ts', 'test/trust.test.mjs', 'linked binding refusal is asserted verbatim', 'binding must be a regular file'],
  ['bin/lib/trust.ts', 'test/projectscaffold.test.mjs', 'project init tests protect the acknowledgement record destination', 'trusted-bindings.json'],
  ['bin/commands/init.ts', 'test/projectscaffold.test.mjs', 'failed acknowledgement leaves the binding and prints the trust remedy', 'Could not record the acknowledgement; run research-vault trust to record it.'],
  ['bin/commands/init.ts', 'test/init.test.mjs', 'the missing-home default pointer notice is asserted verbatim', 'Default pointer not written: no home folder is set (HOME or USERPROFILE).'],
  ['bin/commands/trust.ts', 'test/trust.test.mjs', 'trust status and display labels are asserted', 'Acknowledged: '],
  ['bin/lib/trust.ts', 'docs/REFERENCE.md', 'the acknowledgement record filename and format', 'trusted-bindings.json'],
  ['bin/lib/trust.ts', 'docs/REFERENCE.md', 'the default pointer paths and environment overrides are documented', /^(?=.*XDG_CONFIG_HOME)(?=.*\.config\b)(?=.*\bAPPDATA\b)(?=.*AppData\W+Roaming).*Library\W+Application Support'.*platformPath\.join\(dir, 'research-vault', 'config\.json'\)|`\$XDG_CONFIG_HOME\/research-vault\/config\.json`[^\n]*`~\/\.config\/research-vault\/config\.json`[^\n]*`~\/Library\/Application Support\/research-vault\/config\.json`[^\n]*`%APPDATA%\\research-vault\\config\.json`[^\n]*`~\\AppData\\Roaming\\research-vault\\config\.json`/s],
  ['bin/lib/trust.ts', 'test/trust.test.mjs', 'the acknowledgement record filename and format', 'trusted-bindings.json'],
  ['bin/lib/trust.ts', 'test/trust.test.mjs', 'the required clock error is asserted verbatim', 'acknowledgeBinding: now must be a Date'],
  ['bin/commands/init.ts', 'bin/commands/trust.ts', 'the acknowledgement remedy names research-vault trust', 'research-vault trust'],
  ['scripts/coverage.mjs', 'docs/REFERENCE.md', 'coverage percentages, exclusions and partial-run policy'],
  ['scripts/coverage.mjs', 'AGENTS.md', 'new code must be loaded by a test'],
  ['scripts/deps.ts', 'scripts/coverage.mjs', 'the order and coverage start from the same code extensions and source directories'],
  ['scripts/deps.ts', 'test/deps.test.mjs', 'the order command reports tab-separated levels and sorted import cycle groups'],
  ['scripts/deps.ts', 'test/deps.test.mjs', 'the hook protocol ignores a non-string file_path', '--hook'],
  ['.gitattributes', 'test/coverage.test.mjs', 'the fixture checks the default text and line-ending attributes for TypeScript'],
  ['scripts/check-agentsmd-drift.ts', 'test/coverage.test.mjs', 'command fixture checks the drift diagnostic and leaves the golden unchanged', 'AGENTS.md drift: generator output differs'],
  ['scripts/check-encoding.ts', 'test/coverage.test.mjs', 'command fixture checks the BOM diagnostic and leaves the file unchanged', 'BOM: '],
  ['scripts/coverage.mjs', 'test/coverage.test.mjs', 'lcov table and missing-file and partial-run diagnostics'],
  ['.github/workflows/ci.yml', 'docs/REFERENCE.md', 'Linux coverage step', 'npm run coverage'],
  ['.github/workflows/ci.yml', 'docs/REFERENCE.md', 'the reference lists the development tooling checks in CI order', 'npm run typecheck'],
  ['package.json', '.github/workflows/ci.yml', 'CI invokes npm:coverage'],
  ['package.json', '.github/workflows/ci.yml', 'CI invokes npm:typecheck and npm:lint'],
  ['.github/workflows/ci.yml', 'test/workflow-config.test.mjs', 'the CI guards pin the runner matrix, tooling checks and failure handling', 'npm run typecheck'],
  ['.github/workflows/ci.yml', 'test/baseline-docker.test.mjs', 'Linux CI supplies the base image required by the Docker tests', 'alpine:3'],
  ['.github/workflows/ci.yml', '.github/workflows/release.yml', 'release subscribes to the ci workflow name and requires successful master push runs', /^(?:name: ci|    workflows: \[ci\])$/m],
  ['.github/workflows/release.yml', 'test/workflow-config.test.mjs', 'configuration scans guard release triggers, job eligibility and CI commit identity', 'head_sha'],
  ['.github/workflows/release.yml', 'test/workflow-config.test.mjs', 'the extracted version step and its diagnostics are exercised with fixture manifests', 'Check release versions'],
  ['.github/workflows/release.yml', 'test/workflow-config.test.mjs', 'the extracted release notes commands use a configurable character limit in the changelog fixtures', 'RELEASE_NOTES_LIMIT'],
  ['package.json', '.claude-plugin/marketplace.json', 'manifests.test.mjs requires an entry matching the package name and, when present, its version'],
  ['.github/workflows/release.yml', 'docs/REFERENCE.md', 'release eligibility, manifest versions, existing-release no-op and CI commit identity', 'head_sha'],
  ['bin/commands/gate.ts', 'test/gate-precommit.test.mjs', 'the unreadable binding entry diagnostic', 'binding exists but cannot be read'],
  ['bin/commands/gate.ts', 'test/gate-precommit.test.mjs', 'the unbound staged gate diagnostic', 'staged gated files: none (no .research-vault.json binding here, so nothing is gated)'],
  ['bin/commands/gate.ts', 'docs/REFERENCE.md', 'the unbound staged gate diagnostic', 'staged gated files: none (no .research-vault.json binding here, so nothing is gated)'],
  ['bin/commands/gate.ts', 'docs/REFERENCE.md', "the 'staged and working copies differ' reason gate staged prints for a page's image, script or requirements file", 'staged and working copies differ'],
  ['bin/commands/gate.ts', 'AGENTS.md', 'an unbound clone gates nothing and passes'],
  ['bin/lib/gate.ts', 'test/gate-precommit.test.mjs', 'the git command gate staged names when it cannot list the staged files', '--ignore-submodules=all'],
  ['.github/workflows/ci.yml', 'AGENTS.md', 'CI does not run the staged gate check'],
  ['bin/lib/projectconfig.ts', 'test/gate-precommit.test.mjs', 'malformed binding JSON remains an error with the binding filename'],
  ['bin/lib/resolve.ts', 'test/gate-precommit.test.mjs', 'an unapproved binding vault remains an error', 'a vault outside its repository that is not one of your own'],
  ['package.json', 'AGENTS.md', 'the supported Node floor is repeated in contributor instructions', '>=24.12.0'],
  ['package.json', 'AGENTS.md', 'the contributor instructions name the typecheck script', 'typecheck'],
  ['package.json', 'AGENTS.md', 'the contributor instructions name the lint script'],
  ['package.json', 'README.md', 'the supported Node floor is repeated in installation instructions and the badge; workflow-config.test.mjs compares the values', '24.12.0'],
  ['package.json', 'docs/CODEX.md', 'the supported Node floor is repeated in Codex installation instructions; workflow-config.test.mjs compares the values', '24.12.0'],
  ['package.json', 'schema/AGENTS.golden.md', 'the generated Node floor comes from engines.node', '>=24.12.0'],
  ['package.json', 'test/smoke.test.mjs', 'the version check must enforce the declared engines.node floor', '24.12.0'],
  ['skills/research-teach/assets/quiz.js', 'test/teach-export.test.mjs', 'the delivered classic script emits the attempts-file protocol', 'research-vault-attempts'],
  ['scripts/run-tests.mjs', 'test/npm-test.test.mjs', 'runner timeout options, defaults, whole-run timeout diagnostic and temporary directory cleanup'],
  ['scripts/run-tests.mjs', 'test/npm-test.test.mjs', 'the diagnostic when temporary test home cleanup fails', 'Could not remove temporary test home'],
  ['scripts/run-tests.mjs', '.github/workflows/ci.yml', 'CI job limit must exceed the default whole-run limit'],
  ['scripts/run-tests.mjs', 'AGENTS.md', 'npm test environment isolation and default test, test-file and whole-run limits'],
  ['scripts/run-tests.mjs', 'docs/REFERENCE.md', 'npm test environment isolation and default test, test-file and whole-run limits'],
  ['scripts/run-tests.mjs', 'test/helpers.mjs', 'the runner sets the temporary directory environment variables inherited by test subprocesses'],
  ['test/entry-reads-preload.mjs', 'test/entry-reads.test.mjs', 'the fixture names the entries and counts file in the environment and reads back the JSON counts', 'RV_TEST_ENTRY_COUNTS'],
  ['test/entry-reads-preload.mjs', 'test/entry-reads.test.mjs', 'the fixture names the entry whose first read fails', 'RV_TEST_ENTRY_FAIL_FIRST'],
  ['test/npm-test.test.mjs', 'test/schema.test.mjs', 'the foreign working directory check matches a passing test by name', 'verification scalar types remain searchable with existing enum findings'],
  ['bin/lib/resolve.ts', 'README.md', 'the outside binding vault rule names the user choice', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/resolve.ts', 'docs/ADOPTING.md', 'the outside binding vault rule names the user choice', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/resolve.ts', 'docs/CODEX.md', 'the outside binding vault rule names the user choice', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/resolve.ts', 'skills/research-teach/SKILL.md', 'the outside binding vault rule names the user choice', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/embed.ts', 'README.md', 'the third embedding gate requires endpoint approval', 'RESEARCH_VAULT_EMBED_URL'],
  ['bin/lib/embed.ts', 'docs/REFERENCE.md', 'the third embedding gate requires endpoint approval', 'RESEARCH_VAULT_EMBED_URL'],
  ['bin/lib/embed.ts', 'skills/research-vault-usage/SKILL.md', 'the third embedding gate requires endpoint approval', 'RESEARCH_VAULT_EMBED_URL'],
  ['bin/lib/embed.ts', 'README.md', 'the README names the network opt-in the embedding gate checks', 'RESEARCH_VAULT_ALLOW_NETWORK'],
  ['bin/lib/embed.ts', 'docs/REFERENCE.md', "the Embedding endpoint text lists the gate's refusals in the gate's order", 'no embedding endpoint in .research-vault.json'],
  ['bin/lib/codelinks.ts', 'docs/REFERENCE.md', 'the versions file containment diagnostic is quoted', 'resolves outside the repository'],
  ['bin/lib/lintrules.ts', 'docs/REFERENCE.md', 'the skipped entry link warning is quoted', 'WARN_ENTRY_LINK_SKIPPED'],
  ['bin/lib/lintrules.ts', 'docs/RELIABILITY.md', 'the skipped entry link warning is quoted', 'WARN_ENTRY_LINK_SKIPPED'],
  ['bin/lib/lintrules.ts', 'commands/research-lint.md', 'the skipped entry link warning is quoted', 'WARN_ENTRY_LINK_SKIPPED'],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', 'the certification state refusal is quoted', 'cannot use as a regular workspace state file. Remove it by hand.'],
  ['bin/lib/task.ts', 'skills/research-teach/SKILL.md', 'both certification state names must be regular files', '.teach-certify.ending.json'],
  ['bin/research-vault.ts', 'skills/research-teach/LESSON-FORMAT.md', 'state and attempt refusals use the CLI error prefix', 'error: '],
  ['bin/research-vault.ts', 'skills/research-teach/SKILL.md', 'state and attempt refusals use the CLI error prefix', 'error: '],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', 'the best-effort checker announcement is quoted', /check: evidence\/(?:\$\{lessonNumber\}|NNNN)\/check\.sh/],
  ['bin/lib/task.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the best-effort checker announcement is quoted', /check: evidence\/(?:\$\{lessonNumber\}|NNNN)\/check\.sh/],
  ['bin/lib/task.ts', 'skills/research-teach/SKILL.md', 'the checker announcement must be retained in the run log', /check: evidence\/(?:\$\{lessonNumber\}|NNNN)\/check\.sh/],
  ['bin/lib/teach-export.ts', 'docs/REFERENCE.md', 'the export input path finding is quoted', 'unservable '],
  ['bin/lib/teach-export.ts', 'docs/REFERENCE.md', 'the export input path refusal is quoted', 'teach export: paths resolve outside their allowed locations or cannot be resolved; nothing written'],
  ['bin/lib/teach-export.ts', 'skills/research-teach/SKILL.md', 'the export input path finding is quoted', 'unservable '],
  ['bin/lib/teach-export.ts', 'skills/research-teach/BRAND-FORMAT.md', 'the export walk path finding is quoted', 'unservable '],
  ['bin/lib/terminal.ts', 'docs/REFERENCE.md', 'the isolated Python preflight command is quoted', /(?:python3|<python>) -I -c "import pty"/],
  ['bin/lib/terminal.ts', 'skills/research-teach/SKILL.md', 'the isolated Python preflight command is quoted', /(?:python3|<python>) -I -c "import pty"/],
  ['bin/lib/terminal.ts', 'docs/REFERENCE.md', 'the Python version requirement names the helper API', 'os.set_blocking'],
  ['bin/lib/terminal.ts', 'docs/REFERENCE.md', 'Python starts withhold the executable override', 'PYTHONEXECUTABLE'],
  ['bin/lib/terminal.ts', 'docs/REFERENCE.md', 'the shell never receives the launcher variable', '__PYVENV_LAUNCHER__'],
  ['bin/commands/obsidian.ts', 'docs/REFERENCE.md', 'the output segment and per-destination checks are described', 'output directory'],
  ['bin/commands/obsidian.ts', 'commands/research-obsidian.md', 'the output segment and per-destination checks are described', 'output directory'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LAB-CONTRACT.md', 'lab scripts start with a shebang and are owner-executable', '#!'],
  ['bin/lib/labs.ts', 'skills/research-teach/LAB-CONTRACT.md', 'the lab commands and their author-facing runner constraints share the manifest names, the launch conditions, cleanup and timeout'],
  ['bin/lib/labs.ts', 'skills/research-teach/LAB-CONTRACT.md', 'lab scripts inherit the same eight environment names', /\bPATH\b.*\bHOME\b.*\bUSER\b.*\bLOGNAME\b.*\bSHELL\b.*\bTMPDIR\b.*\bLANG\b.*\bLC_ALL\b/],
  ['bin/lib/labs.ts', 'skills/research-teach/LAB-CONTRACT.md', 'the minimum length of a declared environment value is eight characters', /^(?:# [\s\S]*?\bat least 8 characters\b|(?!# )[\s\S]*?\nconst LAB_ENV_VALUE_MIN = 8;)/],
  ['bin/lib/terminal.ts', 'skills/research-teach/LAB-CONTRACT.md', 'the lab shell gets TERM and loses names that start with CLAUDE', /\b(?:TERM\b.*\bCLAUDE|CLAUDE\b.*\bTERM)\b/],
  ['skills/research-teach/terminal/terminal.mjs', 'skills/research-teach/LAB-CONTRACT.md', 'lesson commands must work in the lab shell when entered line by line', /^export const runText = \(text\) => text\.replace\(\/\\n\+\$\/, ''\)\.split\('\\n'\)\.join\('\\r'\) \+ '\\r';$|^   Write lesson commands that work in that shell when entered line by line\b/m],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/LAB-CONTRACT.md', 'the lab instructions use the Stop and Reset button names', /(?=.*\bStop\b)(?=.*\bReset\b)/],
  ['bin/lib/serve-file.ts', 'skills/research-teach/LAB-CONTRACT.md', 'the export asks the learner to read each script before running it', /read each (?:one|script) before running/i],
  ['bin/lib/teach-export.ts', 'skills/research-teach/LAB-CONTRACT.md', 'the export copies non-HTML support files from lessons/files/ and checks pins for the scripts of selected labs', 'lessons/files/'],
  ['bin/lib/teach-export.ts', 'skills/research-teach/SKILL.md', 'swapping scripts in an exported copy relies on the export keeping the script paths and omitting the manifest'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/LAB-CONTRACT.md', 'scripts live under the lab folder and leave local files with the .local suffix', /labs\/<lab id>\/[\s\S]+?\.local\b/],
  ...[
    'skills/research-teach/baseline/docker/up.sh',
    'skills/research-teach/baseline/kind/up.sh',
    'skills/research-teach/baseline/lima/up.sh',
  ].map<Coupling>(script =>
    [script, 'skills/research-teach/LAB-CONTRACT.md', 'baseline starts use the second-start refusal quoted by the contract', "The lab seems to be started. Run the lab's down script first."]),
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/LAB-CONTRACT.md', 'the Docker start script models a marked settings block, workspace-specific resource names, the plan and the missing-image advice'],
  ['skills/research-teach/baseline/docker/down.sh', 'skills/research-teach/LAB-CONTRACT.md', 'the Docker stop script models cleanup and the report of resources left and kept'],
  ['skills/research-teach/baseline/docker/shell.sh', 'skills/research-teach/LAB-CONTRACT.md', 'the baseline shell prints start advice or replaces itself with a shell in the lab'],
  ['skills/research-teach/baseline/docker/tool.sh', 'skills/research-teach/LAB-CONTRACT.md', 'the baseline tool stand-in models rule 17: named folders only, a refusal outside the workspace, start advice when the lab is down'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/docker/tool.sh', 'the stand-in finds the container by the name the start script gives it', /checksum=\$\(printf '%s' "\$workspace" \| cksum\)/],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/LESSON-FORMAT.md', 'the format quotes the lab box summary for the full output of Run and Reset', 'Show the full output'],
  ['bin/lib/serve-file.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the format quotes the summary over the script paths of a served lab', ' buttons run on this computer'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/LAB-CONTRACT.md', 'the kind lab name is limited to 49 characters and locally written files use .local', /\.local\b[\s\S]*?at most 49 characters|at most 49 characters[\s\S]*?\.local\b/],
  ['skills/research-teach/baseline/kind/down.sh', 'skills/research-teach/LAB-CONTRACT.md', 'the kind stop script reports what remains and what it keeps'],
  ['.github/workflows/ci.yml', 'test/baseline-kind.test.mjs', 'Linux CI supplies the pinned node image required by the kind tests', 'kindest/node:v1.36.1@sha256:3489c7674813ba5d8b1a9977baea8a6e553784dab7b84759d1014dbd78f7ebd5'],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the reference and test node images use the same pinned digest', 'kindest/node:v1.36.1@sha256:3489c7674813ba5d8b1a9977baea8a6e553784dab7b84759d1014dbd78f7ebd5'],
  ...[
    'skills/research-teach/baseline/kind/up.sh',
    'skills/research-teach/baseline/kind/down.sh',
    'skills/research-teach/baseline/kind/shell.sh',
    'skills/research-teach/baseline/lima/up.sh',
    'skills/research-teach/baseline/lima/down.sh',
    'skills/research-teach/baseline/lima/shell.sh',
  ].flatMap((script): Coupling[] => [
    ['skills/research-teach/baseline/docker/down.sh', script, 'baseline scripts reset the same inherited Bash options', 'set +x +v\nset +u\nset +C +a +k\nshopt -u nocasematch\nset -eo pipefail'],
    ['skills/research-teach/baseline/docker/down.sh', script, 'baseline scripts use the same locale and clear CDPATH', 'export LC_ALL=C\nunset CDPATH'],
    ['skills/research-teach/baseline/docker/down.sh', script, 'baseline scripts use the same fail function', "fail() {\n  printf '%s\\n' \"$1\" >&2\n  exit 1\n}"],
    ['skills/research-teach/baseline/docker/down.sh', script, 'baseline scripts use the same Perl time-limit program', /client_limit_program='[\s\S]+?alarm 0;\n    exit 124 if \$timed_out;[\s\S]+?^'$/m],
    ['skills/research-teach/baseline/docker/down.sh', script, 'baseline scripts require a physical installation under a workspace labs folder', 'Run this script from a copy installed under the workspace folders labs/<lab id>/.'],
    ['skills/research-teach/baseline/docker/down.sh', script, 'baseline scripts name labs by id and physical workspace checksum', /checksum=\$\(printf '%s' "\$workspace" \| cksum\)\nlab_name=\$lab_id-\$\{checksum%% \*\}/],
    ['bin/lib/labs.ts', script, 'baseline scripts use the runner lab id pattern', '^[a-z][a-z0-9-]{0,39}$'],
    ['bin/lib/labs.ts', script, 'baseline scripts cap client time limits at the runner maximum', /LAB_TIMEOUT_MAX: number = 7200\b|\$seconds <= 7200\b/],
    ['skills/research-teach/baseline/docker/up.sh', script, 'baseline settings use the same markers', /# Settings\.[\s\S]+?# End settings\./],
    ['skills/research-teach/baseline/docker/up.sh', script, 'the baseline lab id setting must match the installed folder', 'The lab id setting must match the folder name.'],
  ]),
  ...[
    'skills/research-teach/baseline/kind/up.sh',
    'skills/research-teach/baseline/kind/down.sh',
    'skills/research-teach/baseline/kind/shell.sh',
  ].flatMap((script): Coupling[] => [
    ['skills/research-teach/baseline/docker/down.sh', script, 'baseline scripts read the Docker context once with the same time limit and refusal', "context=$(with_limit 60 docker context show) || fail 'Cannot read the Docker context.'"],
    ['skills/research-teach/baseline/docker/down.sh', script, 'baseline Docker calls share the same context and client time limit', 'with_limit 60 docker --context "$context" "$@"'],
    [script, 'test/baseline-kind.test.mjs', 'the fixture replaces the settings block in all kind scripts', /# Settings\\?\.|# End settings\\?\./],
  ]),
  ...[
    'skills/research-teach/baseline/lima/down.sh',
    'skills/research-teach/baseline/lima/shell.sh',
  ].flatMap((script): Coupling[] => [
    ['skills/research-teach/baseline/lima/up.sh', script, 'the Lima scripts default the lab id to the enclosing folder', 'lab_id=$folder_id'],
    ['skills/research-teach/baseline/lima/up.sh', script, 'the Lima scripts set the same lessons folder and driver configuration location', 'export LIMA_HOME="$HOME/.lima-labs"\n# Keep configuration that Lima\'s driver writes (such as GLib settings) with the lab.\nexport XDG_CONFIG_HOME="$LIMA_HOME/_config"'],
    ['skills/research-teach/baseline/lima/up.sh', script, 'the Lima scripts refuse symbolic links for the lessons folder and its configuration', '[[ ! -L "$LIMA_HOME" && ! -L "$XDG_CONFIG_HOME" ]] || fail \'The Lima lessons folder and its _config must not be symbolic links.\''],
    ['skills/research-teach/baseline/lima/up.sh', script, 'the Lima scripts use the same client time limit and wrapper', /client_seconds=10\n\nlima_command\(\) \{[\s\S]+?with_limit "\$seconds" limactl "\$@" 9<&-/],
    ['skills/research-teach/baseline/lima/up.sh', script, 'the Lima scripts share the missing executable refusal', 'limactl is not on the PATH.'],
  ]),
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/lima/up.sh', 'the start scripts default to a local image with a learner override', /image_policy=local[\s\S]+?image-choice\.local/],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/lima/up.sh', 'baseline starts share failure reporting and an exit trap for cleanup', /Failed step: %s\\n[\s\S]+?trap finish_start EXIT/],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/lima/up.sh', 'the start plans report the image policy in the same format', 'Image policy: %s\\n'],
  ['skills/research-teach/baseline/lima/up.sh', 'skills/research-teach/baseline/lima/down.sh', 'start and stop use the same Lima cache location', /case \$\(uname -s\) in\n  Darwin\) cache=\$HOME\/Library\/Caches\/lima ;;\n  \*\) cache=\$\{XDG_CACHE_HOME:-\$HOME\/\.cache\}\/lima ;;/],
  ['skills/research-teach/baseline/lima/up.sh', 'skills/research-teach/baseline/lima/down.sh', 'start and stop lock the lab folder and share forced instance cleanup and the instance listing', /cleanup_seconds=30[\s\S]+?flock\(STDIN, LOCK_EX \| LOCK_NB\)[\s\S]+?stop --force "\$lab_name"[\s\S]+?delete --force "\$lab_name"[\s\S]+?list --format "\$instance_format"/],
  ['skills/research-teach/baseline/lima/up.sh', 'skills/research-teach/baseline/lima/down.sh', 'start and stop filter only Lima’s create hint and give the same empty-folder notice', /list --format "\$instance_format" 2>&1 1>&3 \|\n +perl -ne 'print unless [^\n]+No instance found[^\n]+limactl create[^\n]+ >&2\n +\} 3>&1\) \|\| return 1[\s\S]+?printf 'No lesson machines are in %s\.\\n' "\$LIMA_HOME"/],
  ['skills/research-teach/baseline/kind/shell.sh', 'skills/research-teach/baseline/lima/shell.sh', 'baseline shells use the same non-terminal refusal and tell the learner how to start an absent lab', /Input is not a terminal\.[\s\S]+?The lab is not started\. Start it with the Run button of the lab on the lesson's page/],
  ['skills/research-teach/baseline/lima/up.sh', 'skills/research-teach/SKILL.md', 'the Lima author timeout includes the create and start settings and names the learner override', /(?:download_seconds[^\n]+start_seconds|download_seconds[\s\S]+start_seconds)[\s\S]+?image-choice\.local/],
  ['skills/research-teach/baseline/lima/up.sh', 'SECURITY.md', 'the Lima plan and security guidance name guest powers and the lessons folder', /\.lima-labs[\s\S]+?sudo without a password|sudo without a password[\s\S]+?\.lima-labs/],
  ['skills/research-teach/baseline/lima/up.sh', 'test/baseline-lima.test.mjs', 'the test fixture uses the reference image digest', 'sha256:117816726abbdefc5ef3e38902e81a76f1c76c3610e709999d0885f9d5d9b477'],
  ['skills/research-teach/baseline/lima/up.sh', 'test/baseline-lima.test.mjs', 'the ARM selection test expects the pinned aarch64 release', /ubuntu-26\.04-server-cloudimg-arm64\.img[\s\S]+?sha256:7bcf159e29ad0000bfed9c57875908c39268f5ed1257f4958fa6a9f5f60edd54/],
  ['skills/research-teach/baseline/lima/up.sh', 'test/baseline-lima.test.mjs', 'the test probe and reference template set the same Ubuntu first-boot NIC option', 'internal_netplanOptional: "true"'],
  ['skills/research-teach/baseline/lima/up.sh', 'test/baseline-lima.test.mjs', 'the plan test expects the login privilege notice before creation', 'sudo without a password'],
  ['skills/research-teach/baseline/lima/up.sh', 'test/baseline-lima.test.mjs', 'preflight tests use the same lessons folder and quote the start and cache refusals', /\.lima-labs[\s\S]+?Run the lab's down script first[\s\S]+?The image is not in Lima's cache/],
  ['skills/research-teach/baseline/lima/up.sh', 'test/baseline-lima.test.mjs', 'preflight tests quote the architecture and socket path refusals', /This lesson has no Lima image for this computer's architecture[\s\S]+?The lab's name is too long for Lima's socket path under this home folder/],
  ['skills/research-teach/baseline/lima/up.sh', 'skills/research-teach/SKILL.md', 'the Lima baseline pins images for x86_64 and aarch64', /x86_64[\s\S]+?aarch64/],
  ['skills/research-teach/baseline/lima/up.sh', 'SECURITY.md', 'the Lima template disables propagation of the caller\'s proxy into the guest', /propagateProxyEnv: false|disables propagation of the caller's proxy environment/],
  ['skills/research-teach/baseline/lima/down.sh', 'test/baseline-lima.test.mjs', 'the stop test expects the kept-folder report', 'Kept the Lima lessons folder'],
  ['skills/research-teach/baseline/lima/down.sh', 'test/baseline-lima.test.mjs', 'the stop test expects the empty lessons folder notice', 'No lesson machines are in '],
  ['skills/research-teach/baseline/lima/down.sh', 'test/baseline-lima.test.mjs', 'the stop test expects the failed listing notice after Lima’s reason', 'Could not list the Lima lessons folder.'],
  ['skills/research-teach/baseline/lima/shell.sh', 'test/baseline-lima.test.mjs', 'the shell test expects the absent lab instructions', 'The lab is not started. Start it with the Run button'],
  ['bin/lib/labs.ts', 'test/baseline-lima.test.mjs', 'the Lima runner fixture uses the eight names the lesson runner passes', /\bPATH\b[^\n]*\bHOME\b[^\n]*\bUSER\b[^\n]*\bLOGNAME\b[^\n]*\bSHELL\b[^\n]*\bTMPDIR\b[^\n]*\bLANG\b[^\n]*\bLC_ALL\b/],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'the start scripts use the same refusal for existing lab resources', "The lab seems to be started. Run the lab's down script first."],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'the start scripts default to local images', 'image_policy=local'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'the start scripts default to a 600-second pull limit', 'pull_seconds=600'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'the start scripts report the pull command for an unavailable local image', 'Image is not available locally. Run $pull_command to get it.'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'the start scripts distinguish an image inspection error from an absent image', 'Could not check whether image is available locally: %s'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'baseline starts share failure reporting and an exit trap for cleanup', /Failed step: %s\\n[\s\S]+?trap finish_start EXIT/],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'baseline starts defer signals while establishing the start reservation', "trap '' TERM INT HUP;"],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'the kind clients refuse missing tools before contacting the daemon', /command -v docker[\s\S]+?command -v kind/],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'kind start cleanup and stop remove the cluster by its exact name', 'kind_command 60 delete cluster'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'kind start cleanup and stop remove networks by the matched IDs', 'docker_command network rm "$id"'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/shell.sh', 'kind start and shell identify nodes by the kind ownership label', 'io.x-k8s.kind.cluster'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'the start scripts share the lab network naming rule', 'network_name=$lab_name-net'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'the start plans report the lab label in the same format', 'Lab label: %s\\n'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'the start scripts set equal memory and swap limits in MiB', /--memory "\$\{memory_mib\}m" --memory-swap "\$\{memory_mib\}m"/],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'the start scripts check bounded decimal settings', /\(\( 10#\$value >= (?:1|minimum) && 10#\$value <= maximum \)\)/],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/kind/up.sh', 'the start scripts use the same Perl timer algorithm with a TERM to KILL grace period', /my \$pid = fork;[\s\S]+?local \$SIG\{ALRM\}[\s\S]+?kill "KILL", \$pid/],
  ['skills/research-teach/baseline/docker/down.sh', 'skills/research-teach/baseline/kind/up.sh', 'the baselines share a Docker ownership label derived from the lab name', 'label=research-vault.lab=$lab_name'],
  ['skills/research-teach/baseline/docker/down.sh', 'skills/research-teach/baseline/kind/down.sh', 'the stop reports use the same listing format and fail if listing fails', /objects=\$\("\$list"\) \|\| return 1\n  printf 'Remaining %s with %s: %s\\n'/],
  ['skills/research-teach/baseline/docker/down.sh', 'skills/research-teach/baseline/kind/down.sh', 'the stop scripts read the same Docker image fields', /\{\{\.Image\}\}\{\{"\\t"\}\}\{\{\.Config\.Image\}\}[\s\S]+?\{\{\.Id\}\}\{\{"\\t"\}\}\{\{\.Size\}\}/],
  ['skills/research-teach/baseline/docker/down.sh', 'skills/research-teach/baseline/kind/down.sh', 'the stop reports use the same kept-image format', 'Image kept: %s (%s, %s bytes)\\n'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'kind start cleanup and stop share the lab label', 'label=research-vault.lab=$lab_name'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'kind preflight and the stop report look for nodes with the same cluster label', 'io.x-k8s.kind.cluster=$lab_name'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'the start plan and stop report say that stop removes no image', 'The stop script removes no image.'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'kind start cleanup and stop filter by exact network name and ownership label', '--filter "name=^$network_name$" --filter "label=$label"'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'kind start cleanup and stop use the same network suffix', 'network_name=$lab_name-net'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'kind calls share the lab name and its explicit kubeconfig path', '--name "$lab_name" --kubeconfig "$kubeconfig"'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'kind uses the same provider and context as direct Docker calls', 'export DOCKER_CONTEXT="$context" KIND_EXPERIMENTAL_PROVIDER=docker'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'start and stop use the same local kubeconfig filename', 'kubeconfig.local'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/shell.sh', 'kind readiness and shell target the same control-plane container', 'node=$lab_name-control-plane'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/down.sh', 'the kind start plan and stop report use the same control-plane container name', 'node=$lab_name-control-plane'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/baseline/kind/shell.sh', 'kind readiness and shell use the same admin kubeconfig', '/etc/kubernetes/admin.conf'],
  ['skills/research-teach/baseline/docker/shell.sh', 'skills/research-teach/baseline/kind/shell.sh', 'both lab shells use the same non-terminal refusal', 'Input is not a terminal.'],
  ['skills/research-teach/baseline/docker/shell.sh', 'skills/research-teach/baseline/kind/shell.sh', 'both lab shells give the same start instructions when absent', "The lab is not started. Start it with the Run button of the lab on the lesson's page"],
  ['skills/research-teach/baseline/docker/shell.sh', 'skills/research-teach/baseline/kind/shell.sh', 'both lab shells inspect container state', '{{.State.Running}}'],
  ['skills/research-teach/baseline/docker/shell.sh', 'skills/research-teach/baseline/kind/shell.sh', 'both lab shells exec interactively in the chosen context', 'exec docker --context "$context" exec -it'],
  ['skills/research-teach/baseline/kind/shell.sh', 'test/baseline-kind.test.mjs', 'the kind shell tests expect the same admin kubeconfig path', '/etc/kubernetes/admin.conf'],
  ['skills/research-teach/baseline/kind/shell.sh', 'test/baseline-kind.test.mjs', 'the kind shell tests quote the absent lab instructions', "The lab is not started. Start it with the Run button of the lab on the lesson's page"],
  ['skills/research-teach/baseline/kind/shell.sh', 'test/baseline-kind.test.mjs', 'the kind shell tests quote the non-terminal refusal', 'Input is not a terminal.'],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind tests use the lab ownership label to verify cleanup', 'research-vault.lab'],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind tests use the cluster label to verify cleanup', 'io.x-k8s.kind.cluster'],
  ['skills/research-teach/baseline/kind/down.sh', 'test/baseline-kind.test.mjs', 'the kind tests use the lab ownership label to verify cleanup', 'research-vault.lab'],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind fixture edits the node image, image policy, pull timeout, memory and wait settings', /\bnode_image\b[\s\S]+?\bimage_policy\b[\s\S]+?\bpull_seconds\b[\s\S]+?\bmemory_mib\b[\s\S]+?\bwait_seconds\b/],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind tests pin the name limit refusal', 'lab name must be at most 49 characters'],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind tests pin the memory limit refusal', 'Memory must be a whole number from 6 to 999999999 MiB'],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind tests pin the missing executable refusal', 'kind is not on the PATH'],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind tests pin the already started refusal', "Run the lab's down script first"],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind tests pin the absent local image refusal', 'Image is not available locally'],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the recorder simulates the Docker image inspection diagnostic that start checks with exit status 1', 'No such image:'],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind tests assert the root-shell notice precedes the first mutation', 'node and its shell as root on this machine'],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind tests expect the cluster, node container, network, kubeconfig and node image in the plan', /Cluster: [^\n]*[\s\S]*?Node container: [^\n]*[\s\S]*?Network: [^\n]*[\s\S]*?Kubeconfig file: [^\n]*[\s\S]*?Node image: /],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind pull test expects the image policy before the pull', 'Image policy: '],
  ['skills/research-teach/baseline/kind/down.sh', 'test/baseline-kind.test.mjs', 'the kind tests expect the stop report to name remaining resources and the kept image', /Remaining (?:%s with|clusters with)[\s\S]+?Remaining kubeconfig: [\s\S]+?Image kept: [\s\S]+?The stop script removes no image\./],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind tests quote the start step names', /create the kind cluster[\s\S]+?wait for the node to be Ready|wait for the node to be Ready[\s\S]+?create the kind cluster/],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/SKILL.md', 'the author timeout uses the kind wait and pull settings', /\bwait_seconds\b[\s\S]+?\bpull_seconds\b|\bpull_seconds\b[\s\S]+?\bwait_seconds\b/],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/SKILL.md', 'the kind author id limit leaves room for the workspace checksum in the lab name', /lab name must be at most 49 characters|lab id of 38 characters or fewer/],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/SKILL.md', 'the lesson names the two tools that kind start requires', /command -v docker[\s\S]+?command -v kind|Docker and `kind` are required/],
  ['bin/lib/labs.ts', 'skills/research-teach/SKILL.md', 'the kind author instructions name the manifest checks field', /checks\?: Check\[\]|`checks` entry/],
  ['skills/research-teach/SKILL.md', 'skills/research-teach/LESSON-FORMAT.md', 'both cluster lab paragraphs select and pin the three kind scripts', /For a lab that needs a Kubernetes cluster, copy kind's .*baseline\/kind\/up\.sh.*baseline\/kind\/down\.sh.*baseline\/kind\/shell\.sh.*pin all three/],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/SKILL.md', 'the kind author instructions identify the local kubeconfig file', 'kubeconfig.local'],
  ['skills/research-teach/baseline/kind/up.sh', 'skills/research-teach/LESSON-FORMAT.md', 'the lesson format excludes the local kind kubeconfig file', 'kubeconfig.local'],
  ['skills/research-teach/baseline/kind/up.sh', 'SECURITY.md', 'the cluster lab guidance names the local credentials file', 'kubeconfig.local'],
  ['skills/research-teach/baseline/kind/up.sh', 'SECURITY.md', 'the kind start notice and security guidance say to treat the node shell as root', 'node and its shell as root on this machine'],
  ['skills/research-teach/baseline/kind/up.sh', 'SECURITY.md', 'the kind start plan and security guidance name the read-only mount and loopback API', /mounts the host's \x60?\/lib\/modules\x60? read-only and publishes the Kubernetes API on \x60?127\.0\.0\.1\x60?/],
  ['skills/research-teach/baseline/kind/up.sh', 'SECURITY.md', 'the kind start notice and security guidance state when the memory limit takes effect', 'after the node is ready. There is no process limit.'],
  ['skills/research-teach/baseline/kind/up.sh', 'test/baseline-kind.test.mjs', 'the kind tests check the explicit local kubeconfig path', 'kubeconfig.local'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/docker/down.sh', 'the copied Docker scripts use the same workspace checksum and Docker label', /checksum=\$\(printf '%s' "\$workspace" \| cksum\)\nlab_name=\$lab_id-\$\{checksum%% \*\}\nlabel=research-vault\.lab=\$lab_name/],
  ['skills/research-teach/baseline/docker/down.sh', 'skills/research-teach/baseline/docker/shell.sh', 'the shell script derives the lab name used in the Docker label', /checksum=\$\(printf '%s' "\$workspace" \| cksum\)\nlab_name=\$lab_id-\$\{checksum%% \*\}/],
  ['skills/research-teach/baseline/docker/down.sh', 'skills/research-teach/baseline/docker/shell.sh', 'both Docker scripts derive the lab id from their physical installation directory', 'Run this script from a copy installed under the workspace folders labs/<lab id>/.'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/docker/shell.sh', 'the Docker shell defaults to the start script’s main role', /container_roles=\(main\)|container_role=main/],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/docker/shell.sh', 'both Docker scripts name the container with the lab name, a hyphen and the role', /--name "\$lab_name-\$role"|^container=\$lab_name-\$container_role$/m],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/docker/shell.sh', 'both Docker scripts check whether the named role is running', '{{.State.Running}}'],
  ['skills/research-teach/baseline/docker/shell.sh', 'skills/research-teach/SKILL.md', 'the Docker lab instructions name the shell role setting', 'container_role'],
  ['skills/research-teach/baseline/docker/shell.sh', 'test/baseline-docker.test.mjs', 'the Docker lab fixture changes the shell role setting', 'container_role'],
  ['skills/research-teach/baseline/docker/shell.sh', 'test/baseline-docker.test.mjs', 'the Docker shell fixture locates the opening settings marker', '# Settings.'],
  ['skills/research-teach/baseline/docker/shell.sh', 'test/baseline-docker.test.mjs', 'the Docker shell fixture replaces the settings through the end marker', '# End settings.'],
  ['skills/research-teach/baseline/docker/shell.sh', 'test/baseline-docker.test.mjs', 'the Docker shell test quotes the absent lab instructions', "The lab is not started. Start it with the Run button of the lab on the lesson's page"],
  ['skills/research-teach/baseline/docker/shell.sh', 'skills/research-teach/assets/quiz.js', 'the Docker shell instructions name the lab Run button', /\bthe Run button\b|\['run', 'Run'\]/],
  ['skills/research-teach/baseline/docker/shell.sh', 'test/baseline-docker.test.mjs', 'the Docker shell test quotes the non-terminal input refusal', 'Input is not a terminal.'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/docker/down.sh', 'both Docker lab scripts recognise the same image record header', '# research-vault lab images v1'],
  ['skills/research-teach/baseline/docker/up.sh', 'skills/research-teach/baseline/docker/down.sh', 'the stop script reports the start script’s lock folder', '.start.lock'],
  ['skills/research-teach/baseline/docker/down.sh', 'test/baseline-docker.test.mjs', 'the Docker lab tests use the recognised image record header', '# research-vault lab images v1'],
  ['skills/research-teach/baseline/docker/up.sh', 'test/baseline-docker.test.mjs', 'the Docker lab fixture locates the opening settings marker', '# Settings.'],
  ['skills/research-teach/baseline/docker/up.sh', 'test/baseline-docker.test.mjs', 'the Docker lab fixture replaces the settings through the end marker', '# End settings.'],
  ['skills/research-teach/baseline/docker/up.sh', 'test/baseline-docker.test.mjs', 'the Docker lab tests inspect the start script label', 'research-vault.lab'],
  ['skills/research-teach/baseline/docker/down.sh', 'test/baseline-docker.test.mjs', 'the Docker lab tests check what remains under the stop script label', 'research-vault.lab'],
  ['skills/research-teach/baseline/docker/up.sh', 'test/baseline-docker.test.mjs', 'the Docker lab tests inspect the start script’s workspace path label', 'research-vault.lab-path'],
  ['skills/research-teach/baseline/docker/down.sh', 'test/baseline-docker.test.mjs', 'the Docker lab tests verify the workspace path reported by the stop script', 'research-vault.lab-path'],
  ['bin/lib/labs.ts', 'skills/research-teach/baseline/docker/up.sh', 'the Docker start script uses the runner lab id pattern', '^[a-z][a-z0-9-]{0,39}$'],
  ['bin/lib/labs.ts', 'skills/research-teach/baseline/docker/down.sh', 'the Docker stop script uses the runner lab id pattern', '^[a-z][a-z0-9-]{0,39}$'],
  ['bin/lib/labs.ts', 'skills/research-teach/baseline/docker/shell.sh', 'the Docker shell script uses the runner lab id pattern', '^[a-z][a-z0-9-]{0,39}$'],
  ['bin/lib/labs.ts', 'skills/research-teach/SKILL.md', 'the Docker lab secret minimum is eight characters', /LAB_ENV_VALUE_MIN = 8\b|eight characters/],
  ['bin/lib/labs.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the Docker lab secret minimum is eight characters', /LAB_ENV_VALUE_MIN = 8\b|eight characters/],
  ['bin/lib/labs.ts', 'skills/research-teach/baseline/docker/up.sh', 'Docker start step time limits use the runner maximum', /LAB_TIMEOUT_MAX: number = 7200\b|\$seconds <= 7200\b/],
  ['bin/lib/labs.ts', 'skills/research-teach/baseline/docker/down.sh', 'the Docker stop client timer uses the runner maximum', /LAB_TIMEOUT_MAX: number = 7200\b|\$seconds <= 7200\b/],
  ['bin/lib/labs.ts', 'skills/research-teach/baseline/docker/shell.sh', 'the Docker shell client timer uses the runner maximum', /LAB_TIMEOUT_MAX: number = 7200\b|\$seconds <= 7200\b/],
  ['bin/lib/labs.ts', 'skills/research-teach/SKILL.md', 'the Docker lab timeout uses the runner maximum', /LAB_TIMEOUT_MAX: number = 7200\b|up to 7200 seconds/],
  ['bin/lib/labs.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the Docker lab timeout uses the runner maximum', /LAB_TIMEOUT_MAX: number = 7200\b|up to 7200 seconds/],
  ['skills/research-teach/SKILL.md', 'skills/research-teach/LESSON-FORMAT.md', 'both paragraphs give the Docker baseline copy and manifest instructions', /For a lab that uses the Docker baseline, copy.*Set the lab id to the folder name\..*copy .down\.sh. unchanged\..*List every secret name.*prepare limit for each container/],
  ['skills/research-teach/SKILL.md', 'skills/research-teach/MISSION-FORMAT.md', 'profile search/capture topic and draft/depth bullet markers shared by the interview and format', /--topics? teach-profile|- Draft:|- Depth:/],
  ['skills/research-teach/SKILL.md', 'bin/lib/teach.ts', 'item 3 defines the Depth value reading that isReadingCourse reads', /`reading`|'reading'/],
  ['skills/research-teach/SKILL.md', 'README.md', 'the learning introduction names the profile topic and author interview', TEACH_PROFILE_SUMMARY],
  ['skills/research-teach/SKILL.md', 'docs/REFERENCE.md', 'the teaching summary names the profile topic and author interview', TEACH_PROFILE_SUMMARY],
  ['bin/lib/capture-operation.ts', 'bin/commands/capture.ts', 'opt-in key syntax and structured validation error protocol', 'INPUT_INVALID'],
  ['bin/lib/capture-operation.ts', 'docs/RELIABILITY.md', 'receipt v1, replay and lock recovery protocol', 'historical'],
  ['bin/commands/capture.ts', 'docs/REFERENCE.md', 'opt-in operation-id and receipt output contract', 'operation-id'],
  ['bin/lib/capture-operation.ts', 'skills/research-orchestrate/workflow', 'the Write step runs capture --batch with --operation-id and branches on recoveryStateCreated, LOCK_BUSY, RECEIPT_IO and INPUT_CHANGED', 'recoveryStateCreated'],
  ['bin/lib/capture-operation.ts', 'skills/research-orchestrate/SKILL.md', 'unprotected recovery restates the recovery cases', 'recoveryStateCreated'],
  ['bin/lib/ids.ts', 'skills/research-orchestrate/workflow', 'the Write prompt restates slugify: the stopword list, the six-word limit and the t- slug of a title with no word left'],
  ['bin/lib/ids.ts', 'test/skills.test.mjs', 'the slug stopword source scan gets probe candidates from the STOPWORDS declaration', 'STOPWORDS'],
  ['bin/commands/verify.ts', 'skills/research-orchestrate/workflow', 'the Write step runs verify --quotes with --by-id so a row is recorded as an agent\'s and reads found, foundIn and context from its output', '--quotes'],
  ['bin/commands/verify.ts', 'skills/research-orchestrate/SKILL.md', 'section 4 closes questions with --answered-by', 'answered-by'],
  ['bin/lib/capture-entry.ts', 'skills/research-orchestrate/workflow', 'the Write step reads a repeated URL by the duplicate message', 'existing entry with same url'],
  ['bin/lib/capture-entry.ts', 'skills/research-orchestrate/workflow', 'the Write step reads a title clash by the id-taken error', 'id taken'],
  ['bin/lib/capture-entry.ts', 'docs/RELIABILITY.md', 'a title clash is described by the id-taken error', 'id taken'],
  ['bin/commands/capture.ts', 'docs/REFERENCE.md', 'the unresolved-reference refusal of capture and --batch is quoted', 'unresolved reference: '],
  ['bin/lib/capture-entry.ts', 'docs/REFERENCE.md', 'the unresolved-reference refusal of capture and --batch is quoted', 'unresolved reference: '],
  ['bin/lib/ids.ts', 'docs/REFERENCE.md', 'the empty-slug id rule is restated: t- and the first 8 hex characters of the title\'s SHA-256'],
  ['skills/research-orchestrate/SKILL.md', 'docs/RELIABILITY.md', 'the run directory, the retry rule and the quote-matched row are restated', 'quote-matched'],

  ['bin/lib/codex-review.ts', 'agents/claims-reviewer.md', 'the shared policy and PASS/FAIL-as-sent review protocol'],
  ['bin/lib/codex-review.ts', 'agents/lesson-reader.md', 'the shared reader policy and READS/REVISE protocol'],
  ['bin/lib/codex-review.ts', 'bin/lib/host-install.ts', 'the generated review command and default model/effort'],
  ['bin/lib/codex-review.ts', 'SECURITY.md', 'the Codex CLI handoff and absence of a plugin network gate'],
  ['bin/lib/node-floor.mjs', 'SECURITY.md', 'the compile cache folder that a hook launcher turns on', 'compile-cache'],
  ['SECURITY.md', 'test/codex-review.test.mjs', 'the inventory states that the Codex review has no plugin network gate', 'does not gate the review'],
  ['bin/lib/codex-review.ts', 'docs/CODEX.md', 'the Codex executable, role verdicts, and report write and cleanup order', 'FAIL-as-sent'],
  ['bin/commands/host.ts', 'docs/CODEX.md', 'the installation and review CLI contract, including the review exit statuses and report notice', 'Codex review report: '],
  ['bin/commands/host.ts', 'docs/REFERENCE.md', 'the host command reference, including the review exit statuses'],
  ['bin/research-vault.ts', 'docs/CODEX.md', 'the stderr diagnostic and exit status for a thrown review error', 'error:'],
  ['bin/lib/host-install.ts', 'hooks/codex.ts', 'the generated Codex hook event names match the adapter'],
  ['bin/lib/host-install.ts', 'agents/claims-reviewer.md', 'the shared reviewer body and generated Codex dispatch identity'],
  ['bin/lib/host-install.ts', 'agents/lesson-reader.md', 'the shared reader body and generated Codex dispatch identity'],
  ['bin/lib/host-install.ts', 'skills/research-claims-gate/SKILL.md', 'the exact Claude dispatch and plugin-root forms translated for Codex'],
  ['bin/lib/host-install.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the Codex copy ships the reference named by the lesson format', 'docs/REFERENCE.md'],
  ['bin/lib/host-install.ts', 'skills/research-teach/SKILL.md', 'the Codex copy translates the reader dispatch and plugin-root forms and ships the named reference', 'docs/REFERENCE.md'],
  ['bin/lib/host-install.ts', 'skills/research-orchestrate/SKILL.md', 'the Codex copy translates plugin-root paths and ships the named reference and orchestrator contract', 'docs/ORCHESTRATOR-INTEGRATION.md'],
  ['bin/lib/host-install.ts', 'commands/research-init.md', 'the Codex copy ships the reference named by the command wrapper', 'docs/REFERENCE.md'],
  ['bin/lib/host-install.ts', 'test/skills.test.mjs', 'the document pointer guard uses the plugin-root placeholder translated for Codex', '${CLAUDE_PLUGIN_ROOT}'],
  ...['authoring', 'capture', 'librarian', 'verify'].map<Coupling>((skill: string) =>
    ['bin/lib/host-install.ts', `skills/research-${skill}/SKILL.md`, 'the CLI definition and Claude path resolution translated for Codex', '- CLI: ']),
  ['bin/lib/host-install.ts', 'skills/research-authoring/SKILL.md', 'the Codex copy removes the Claude CLI path instruction by its opening words', 'Use the full CLI path'],
  ...['review', 'vault-usage'].map<Coupling>((skill: string) =>
    ['bin/lib/host-install.ts', `skills/research-${skill}/SKILL.md`, 'the Codex copy translates the CLI definition and ships the named orchestrator contract', 'docs/ORCHESTRATOR-INTEGRATION.md']),
  ...['authoring', 'capture', 'claims-gate', 'librarian', 'orchestrate', 'review', 'teach', 'vault-usage', 'verify'].map<Coupling>((skill: string) =>
    [`skills/research-${skill}/SKILL.md`, 'test/skills.test.mjs', 'the plugin-root CLI definition is pinned', '- CLI: `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs"`.']),
  ['bin/lib/host-install.ts', 'docs/REFERENCE.md', 'the documented Codex launcher ships the reference for command help', '.research-vault-host/codex/run.mjs'],
  ['bin/lib/host-install.ts', 'bin/research-vault.ts', 'the Codex package includes the document the CLI reads for command help', 'docs/REFERENCE.md'],
  ['bin/lib/host-install.ts', 'test/host-install.test.mjs', 'the installed launcher backs the documented entry point and prints command help', '.research-vault-host/codex/run.mjs'],
  ['bin/lib/host-install.ts', 'test/release-tree.test.mjs', 'the generated launcher and payload locations and the exclusion of development files', '.research-vault-host/codex/run.mjs'],
  ['bin/commands/host.ts', 'test/release-tree.test.mjs', 'host paths identifies the installed payload in its package field'],
  ['skills/research-claims-gate/SKILL.md', 'test/host-install.test.mjs', 'the Codex copy replaces the claims reviewer at the dispatch step', '**Dispatch.** ONE subagent:'],
  ['skills/research-claims-gate/SKILL.md', 'test/host-install.test.mjs', 'the Codex CLI definition preserves the instructions that follow the Claude CLI path instruction', 'Run every command below from the bound repo root'],
  ['skills/research-teach/SKILL.md', 'test/host-install.test.mjs', 'the Codex copy uses the launcher for the check wrapper, terminal start and lesson reader dispatch', 'teach serve --terminal <workspace>'],
  ['bin/lib/host-install.ts', 'test/host-install.test.mjs', 'the manifest shape refusal message', 'invalid Codex installation manifest'],
  ['bin/lib/host-install.ts', 'test/host-install.test.mjs', 'the owned file hash refusal message', 'invalid owned installation file'],
  ['bin/lib/host-install.ts', 'test/host-install.test.mjs', 'the package shape refusal message', 'not a research-vault package'],
  ['docs/REFERENCE.md', 'test/host-install.test.mjs', 'the tests check the documented launch forms and command help through the installed launcher', 'Running the CLI'],
  ['bin/lib/host-install.ts', 'skills/research-orchestrate/workflow', 'the Codex copy pins the script\'s CLI line to the launcher', 'const CLI = `node "${args.cli}" `'],
  ['bin/lib/host-install.ts', 'skills/research-orchestrate/workflow', 'the Codex copy rewrites the script\'s args comment', 'cli = absolute path to research-vault.mjs'],
  ['hooks/codex.ts', 'hooks/hooks.json', 'the four lifecycle event names and shared handler selection'],
  ['hooks/hooks.json', 'test/release-tree.test.mjs', 'the tracked copy runs the registered Node hooks with the plugin-root placeholder expanded', '${CLAUDE_PLUGIN_ROOT}'],
  ['hooks/codex.ts', 'scripts/deps.mjs', 'Dependencies maps to the development PostToolUse --hook protocol'],
  ['bin/research-vault', 'bin/research-vault.mjs', 'the shim execs ./research-vault.mjs by name'],
  ['bin/research-vault.mjs', 'test/entry-functions.test.mjs', 'the launcher calls the exported entry point', /\bmain\(\);/],
  ['bin/research-vault.mjs', 'test/launcher.test.mjs', 'the CLI launcher checks the floor and enables the cache before importing and awaiting the dispatcher'],
  ['bin/research-vault.ts', 'docs/REFERENCE.md', 'command help reads the table at run time and expects a row for every command in the dispatch map'],
  ['bin/research-vault.ts', 'docs/REFERENCE.md', 'trust in the usage line and command reference row', 'trust'],
  ['bin/research-vault.ts', 'test/smoke.test.mjs', 'the tests check usage and help output and require a reference row for every command in the dispatch map', '--help'],
  ['bin/research-vault.ts', 'test/launcher.test.mjs', 'the CLI and shim launcher tests pin the usage line', 'research-vault <command> [options]'],
  ['bin/research-vault.ts', 'test/release-tree.test.mjs', 'the tracked CLI prints the first usage line', 'research-vault <command> [options]'],
  ['test/smoke.test.mjs', 'docs/REFERENCE.md', 'the tests require a table row for every command, check the help output against it and require each flag name in its command row or section'],
  ['bin/lib/fsutil.ts', 'schema/taxonomy.json', 'TYPE_FOLDER keys and folders equal artifact_type and stage_by_folder keys'],
  ['bin/lib/fsutil.ts', 'agents/claims-reviewer.md', 'the {sources,notes,...} folder list is TYPE_FOLDER'],
  ['bin/lib/validate.ts', 'bin/lib/lintrules.ts', 'ENUM_META needs an entry for every CONTROLLED_FIELDS field', 'CONTROLLED_FIELDS'],
  ['bin/lib/manifest.ts', 'bin/lib/lintrules.ts', "the '.vault-manifest.json' literal is written in both", '.vault-manifest.json'],
  ['bin/lib/fsutil.ts', 'bin/lib/lintrules.ts', 'lint and readEntry recheck containment on an entry or type folder link', 'assertInsideVault(dirname('],
  ['bin/lib/manifest.ts', 'hooks/pre-web.ts', 'pre-web uses the manifest freshness defaults and preserves its date and edge diagnostics', /buildManifest: now must be a Date[\s\S]*buildManifest: expected a string edge target/],
  ['bin/lib/manifest.ts', 'schema/frontmatter.schema.json', 'edge_fields must contain backlink and reference_only string arrays', 'edge_fields'],
  ['bin/lib/manifest.ts', 'schema/taxonomy.json', 'CONFIRMING_RESULTS is a subset of verification_result'],
  ['bin/lib/manifest.ts', 'test/manifest.test.mjs', 'the tests pin the previous manifest entry format, shrink refusal text and backlink key order', 'manifest not written: it would drop'],
  ['bin/lib/ids.ts', 'bin/lib/citations.ts', 'makeId output must match ID_RE'],
  ['bin/lib/ids.ts', 'bin/lib/agentsmd.ts', 'the filename-is-the-id rule is restated in the generated AGENTS.md'],
  ['bin/lib/hash.ts', 'bin/lib/gate.ts', "sha256 formats differ: 'sha256:<hex>' stored, bare hex in the ledger", 'sha256:'],
  ['bin/lib/stale.ts', 'vault-template/meta/freshness-policy.md', 'the last_verified rule and the volatility windows are restated in §2-3', 'last_verified'],
  ['bin/lib/stale.ts', 'vault-template/meta/prompt-templates/verify-entry.md', 'steps 1-2 restate the last_verified rule and the windows', 'last_verified'],
  ['bin/lib/stale.ts', 'skills/research-vault-usage/SKILL.md', 'the 90-day window and the last_verified rule are written out', 'last_verified'],
  ['bin/commands/search.ts', 'docs/REFERENCE.md', 'the --sort values and the no tier / fresh / stale annotation words', 'no tier'],
  ['schema/taxonomy.json', 'vault-template/meta/freshness-policy.md', 'refresh_after_days are hand-copied into the §2 table; method and result lists into §5', 'tool-probe'],
  ['schema/taxonomy.json', 'vault-template/meta/prompt-templates/verify-entry.md', 'windows in step 2, method and result lists in steps 3-4', 'tool-probe'],
  ['schema/taxonomy.json', 'vault-template/meta/prompt-templates/probe-tool.md', 'verification method names', 'tool-probe'],
  ['schema/taxonomy.json', 'skills/research-verify/SKILL.md', 'method and result lists', 'tool-probe'],
  ['schema/taxonomy.json', 'skills/research-capture/SKILL.md', 'the enum lists under Optional fields (authority_basis among them)', 'community-report'],
  ['schema/taxonomy.json', 'docs/REFERENCE.md', 'volatility windows, domain values and the extensible fields are hand-listed', 'llm-assisted-dev'],
  ['schema/taxonomy.json', 'README.md', 'the volatility windows are written as prose', /\b90\b/],
  ['schema/taxonomy.json', 'skills/research-vault-usage/SKILL.md', 'the freshness section repeats the fast refresh_after_days window of 90 days', 'fast'],
  ['schema/taxonomy.json', 'schema/AGENTS.golden.md', 'the generated stable, slow and fast windows come from refresh_after_days', '1095'],
  ['schema/taxonomy.json', 'test/helpers.mjs', 'put() hardcodes domain, method, by_type, result and volatility values', 'by_type'],
  ['schema/taxonomy.json', 'bin/lib/capture-entry.ts', 'the default domain, volatility, source_type, confidence, outcome, state and language values', 'source_type'],
  ['bin/lib/schema.ts', 'schema/taxonomy.json', 'the taxonomy shape, including the stage rows required by capture', 'stage_by_folder'],
  ['bin/lib/schema.ts', 'schema/frontmatter.schema.json', 'the vault field lists and edge map shape', 'intended_targets'],
  ['bin/lib/schema.ts', 'schema/teach.schema.json', 'the teach field lists and edge map shape', 'derived_forbidden'],
  ['bin/lib/schema.ts', 'schema/teach-taxonomy.json', 'the teach enums and folder map shape', 'type_folder'],
  ['bin/lib/schema.ts', 'test/schema.test.mjs', 'the shape refusal tests assert file, field and type diagnostics verbatim', 'an array of strings'],
  ['schema/taxonomy.json', 'test/schema.test.mjs', 'the shipped vocabulary literals and the notes stage row used in a fixture', 'software-engineering'],
  ['schema/frontmatter.schema.json', 'test/schema.test.mjs', 'the shipped common field order and the malformed common list fixture', 'common'],
  ['schema/teach.schema.json', 'test/schema.test.mjs', 'the shipped common fields and the malformed derived list fixture', 'derived_forbidden'],
  ['schema/teach-taxonomy.json', 'test/schema.test.mjs', 'the shipped attempt folder and the missing type_folder fixture', 'attempts'],
  ['test/helpers.mjs', 'test/isolation.test.mjs', 'the source guard matches the testEnv helper by name', 'testEnv'],
  ['bin/lib/git.ts', 'test/git.test.mjs', 'the invocation test checks the fixed Git overrides and their order', /['"]-c['"]\s*,\s*['"]hook\.post-index-change\.enabled=false['"]/],
  ['bin/lib/git.ts', 'SECURITY.md', 'the Git overrides, supported versions and limits are restated', 'safe.bareRepository=explicit'],
  ['bin/lib/git.ts', 'test/teach-labs.test.mjs', 'the process guard checks the child_process import and sole Git launch', 'execFileSync'],
  ['schema/teach-taxonomy.json', 'skills/research-teach/LEARNING-RECORD-FORMAT.md', 'kind values, types and the learning-records folder are hand-copied', 'learning-records'],
  ['skills/research-teach/SKILL.md', 'skills/research-teach/LEARNING-RECORD-FORMAT.md', 'the learning-record commands refer to the heading of the section that defines the CLI', '0. Resolve paths once'],
  ['schema/frontmatter.schema.json', 'bin/lib/graph.ts', 'DEPENDENCY_RELS must be a subset of edge_fields.backlink'],
  ['schema/frontmatter.schema.json', 'hooks/pre-web.ts', 'title, topics, summary, source_url, status and type are read by name', 'source_url'],
  ['bin/commands/init.ts', 'vault-template/README.md', 'VAULT_MARKERS names this file for non-empty detection'],
  ['bin/commands/init.ts', 'vault-template/CLAUDE.md', 'VAULT_MARKERS names this file for non-empty detection'],
  ['bin/commands/init.ts', 'vault-template/GEMINI.md', 'VAULT_MARKERS names this file for non-empty detection'],
  ['vault-template/GEMINI.md', 'docs/REFERENCE.md', 'the Gemini launcher guidance describes where the template points', /See AGENTS\.md in this directory|`AGENTS\.md` via the vault's `GEMINI\.md`/],
  ['bin/commands/init.ts', 'commands/research-init.md', 'the non-clobber and --refresh-docs behaviour is described', 'refresh-docs'],
  ['bin/commands/init.ts', 'bin/lib/resolve.ts', 'init derives home from HOME||USERPROFILE, resolve from os.homedir()'],
  ['bin/lib/resolve.ts', 'bin/commands/check.ts', 'the vault refusal names the command-line override', '--vault'],
  ['bin/lib/resolve.ts', 'test/resolve.test.mjs', 'the vault refusal names the environment override', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/resolve.ts', 'test/resolve.test.mjs', 'the vault refusal names the command-line override', '--vault'],
  ['bin/lib/resolve.ts', 'test/search.test.mjs', 'search reports the outside-vault refusal', 'vault outside its repository'],
  ['bin/lib/resolve.ts', 'test/teach.test.mjs', 'teach reports the outside-vault refusal', 'vault outside its repository'],
  ['bin/lib/resolve.ts', 'test/stopgate.test.mjs', 'the stop gate reports the outside-vault refusal', 'vault outside its repository'],
  ['bin/lib/resolve.ts', 'test/codex-hooks.test.mjs', 'Codex hooks report the outside-vault refusal', 'vault outside its repository'],
  ['bin/lib/resolve.ts', 'test/projectscaffold.test.mjs', 'failed acknowledgement leaves discovery refused', 'The binding at'],
  ['bin/commands/init.ts', 'test/projectscaffold.test.mjs', 'project init warns about a refused outside vault binding only after acknowledgement failure', 'Warning: this binding names a vault outside the repository.'],
  ['bin/lib/resolve.ts', 'docs/REFERENCE.md', 'the vault resolution order is written out', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/resolve.ts', 'commands/research-init.md', 'the vault resolution order is written out', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/resolve.ts', 'SECURITY.md', 'the outside vault rule is written out', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/resolve.ts', 'bin/commands/init.ts', 'the init notice repeats that RESEARCH_VAULT_PATH precedes the config pointer in resolveVault', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/resolve.ts', 'README.md', 'the binding instructions repeat that --vault precedes the binding in resolveVault', '--vault'],
  ['bin/lib/resolve.ts', 'SECURITY.md', 'the binding rules repeat that --vault precedes the binding in resolveVault', '--vault'],
  ['bin/lib/resolve.ts', 'skills/research-vault-usage/SKILL.md', 'the vault resolution order is written out', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/resolve.ts', 'skills/research-orchestrate/SKILL.md', 'the vault resolution order is written out', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/resolve.ts', 'skills/research-claims-gate/SKILL.md', 'the vault resolution order is written out', 'RESEARCH_VAULT_PATH'],
  ['bin/lib/resolve.ts', 'hooks/session-start.ts', "the source label 'project' gates the workspace briefs"],
  ['bin/lib/projectconfig.ts', 'docs/REFERENCE.md', 'EXTENSIBLE_TAXONOMY_FIELDS, topic_aliases, usage.text, the embedding block, the lab block and the non-extensible list'],
  ['bin/lib/embed.ts', 'SECURITY.md', 'the third embedding gate, the request shape, the bearer key and the index file', 'RESEARCH_VAULT_EMBED_KEY'],
  ['bin/lib/embed.ts', 'docs/REFERENCE.md', 'the index file path', 'embeddings.jsonl'],
  ['bin/lib/embed.ts', 'SECURITY.md', 'the endpoint mismatch and request failure lines are quoted', /to allow this embedding endpoint|embedding endpoint request failed/],
  ['bin/lib/embed.ts', 'SECURITY.md', 'the deadline refusal is quoted with the default duration', 'embedding endpoint timed out after '],
  ['bin/lib/embed.ts', 'SECURITY.md', 'the byte limit refusal is quoted with the default size', 'embedding endpoint response is larger than '],
  ['bin/lib/embed.ts', 'SECURITY.md', 'the unusable index refusal is quoted', 'embedding index is not usable; run embed again'],
  ['bin/lib/embed.ts', 'docs/REFERENCE.md', 'the unusable index refusal is quoted', 'embedding index is not usable; run embed again'],
  ['bin/lib/embed.ts', 'docs/REFERENCE.md', 'the default deadline and response byte limit are documented'],
  ['bin/lib/embed.ts', 'bin/commands/embed.ts', 'index validation depends on the header and row shapes written by embed'],
  ['bin/lib/embed.ts', 'test/embed.test.mjs', 'the embedding approval variable and refusal messages', 'RESEARCH_VAULT_EMBED_URL'],
  ['bin/lib/embed.ts', 'test/search.test.mjs', 'the embedding approval variable and refusal messages', 'RESEARCH_VAULT_EMBED_URL'],
  ['bin/lib/embed.ts', 'SECURITY.md', 'the three gates', 'RESEARCH_VAULT_ALLOW_NETWORK'],
  ['bin/commands/embed.ts', 'SECURITY.md', 'the batch size', /BATCH = 64;|in batches of 64,/],
  ['bin/commands/embed.ts', 'SECURITY.md', 'the window destination line before the first request is quoted', 'embed: sending '],
  ['bin/commands/search.ts', 'SECURITY.md', 'the query destination line before the request is quoted', 'search: sending the query to '],
  ['bin/commands/embed.ts', 'test/embed.test.mjs', 'the destination line before sending windows', 'embed: sending '],
  ['bin/commands/search.ts', 'docs/REFERENCE.md', '--semantic, the stale weight and the refusals', 'semantic'],
  ['bin/commands/search.ts', 'SECURITY.md', 'the index identity refusal is quoted', 'embedding index was built for another endpoint or model; run embed again'],
  ['bin/commands/search.ts', 'docs/REFERENCE.md', 'the index identity refusal is quoted', 'embedding index was built for another endpoint or model; run embed again'],
  ['bin/commands/search.ts', 'SECURITY.md', 'the dimension mismatch refusal is quoted with placeholders', ' dimensions and the endpoint returned '],
  ['bin/commands/search.ts', 'docs/REFERENCE.md', 'the dimension mismatch refusal is quoted with placeholders', ' dimensions and the endpoint returned '],
  ['bin/commands/search.ts', 'test/search.test.mjs', 'the destination line before sending a query', 'search: sending the query to '],
  ['bin/lib/manifest.ts', 'test/search.test.mjs', 'the manifest clock refusal reaches a direct search caller verbatim', 'buildManifest: now must be a Date'],
  ['bin/lib/usagelog.ts', 'docs/REFERENCE.md', 'the usage log path and the event kinds and fields', 'usage.jsonl'],
  ['bin/lib/usagelog.ts', 'SECURITY.md', 'the usage log path and the usage.text flag', 'usage.jsonl'],
  ['bin/lib/usagelog.ts', 'vault-template/.gitignore', 'the log lives under _index/, which the template ignores', '_index'],
  ['bin/lib/usagelog.ts', 'test/usagelog.test.mjs', 'the required clock error is asserted verbatim', 'appendUsage: now must be a Date'],
  ['bin/lib/usagelog.ts', 'test/search.test.mjs', 'the search timestamp is read from the usage log', 'usage.jsonl'],
  ['bin/lib/usagelog.ts', 'test/preweb.test.mjs', 'the pre-web timestamp is read from the usage log', 'usage.jsonl'],
  ['bin/lib/usagelog.ts', 'test/posttooluse.test.mjs', 'the citation timestamps are read from the usage log', 'usage.jsonl'],
  ['bin/lib/projectconfig.ts', 'commands/research-init.md', "the config keys and 'volatility defaults to fast'"],
  ['bin/commands/obsidian.ts', 'commands/research-obsidian.md', "the '_obsidian' default", '_obsidian'],
  ['bin/commands/obsidian.ts', 'SECURITY.md', 'the Obsidian view checks every destination against the resolved output directory', 'outside the output directory or cannot be resolved'],
  ['bin/lib/files.ts', 'vault-template/.gitignore', 'SKIP_DIRS and the ignore list both name _index and _obsidian', '_obsidian'],
  ['bin/lib/writer-lock.ts', 'vault-template/.gitignore', 'the receipt and lock directory the opt-in path writes is ignored', '.capture-operations'],
  ['skills/research-orchestrate/workflow', 'vault-template/.gitignore', 'the run directory the Write step writes plans to is ignored', '.research-tasks'],
  ['skills/research-orchestrate/SKILL.md', 'vault-template/.gitignore', 'unprotected recovery names the ignored run directory', '.research-tasks'],
  ['bin/lib/files.ts', '.gitignore', 'SKIP_DIRS and the ignore list both name _index and _obsidian', '_obsidian'],
  ['bin/lib/citations.ts', 'bin/lib/gate.ts', "checkCitations status values 'ok', 'stale', 'uncovered'"],
  ['bin/lib/gate.ts', 'skills/research-claims-gate/SKILL.md', 'VERDICTS, LEDGER_FILENAME and the fact:N/quiz:N unit names', '.research-vault-ledger.jsonl'],
  ['bin/lib/gate.ts', 'agents/claims-reviewer.md', 'the renderEvidence line format, unit names and verdict tokens; recordVerdict hashes this file into the reviewer field'],
  ['bin/lib/gate.ts', 'skills/research-claims-gate/SKILL.md', "the 'image: <workspace-relative path> sha256:<hash>' evidence line and the img:<src> unit name are copied", 'image: '],
  ['bin/lib/gate.ts', 'docs/REFERENCE.md', "the 'image: <workspace-relative path> sha256:<hash>' evidence line and the img:<src> unit name are copied", 'image: '],
  ['bin/lib/gate.ts', 'docs/REFERENCE.md', "the Gate rule states that the task or step unit hashes evidence/NNNN/requirements.json, and that gate staged and the Stop hook take a lesson from that file", 'evidence/NNNN/requirements.json'],
  ['bin/lib/gate.ts', 'docs/REFERENCE.md', 'both hooks share the binding-folder filter for workspace, gate glob and code glob matches',
    /^export function gatedFiles\([^\n]+\n  const inside = insideFileFilter\(repoRoot\);\n  const files = findWorkspaces[^\n]+\.filter\(inside\);\n  const globs = [^\n]+\n  if \(globs\.length\) files\.push\(\.\.\.expandFiles\(globs, resolve\(repoRoot\)\)\.filter\(inside\)\);\n  for \(const codeFile of codeFiles\(cfg, repoRoot\)\.filter\(inside\)\) \{|^- \*\*Gate\.\*\*[^\n]* The Stop hook and the post-edit hook do not gate a matched file that resolves outside the folder of `\.research-vault\.json`\.$/m],
  ['bin/lib/gate.ts', 'agents/claims-reviewer.md', "the 'image: <path> sha256:<hash>' evidence line the reviewer may open", 'image: '],
  ['bin/lib/gate.ts', 'hooks/stop-gate.ts', 'the PASS|MERIT text the hook prints', 'MERIT'],
  ['bin/lib/gate.ts', 'bin/commands/gate.ts', 'the marked-unit refusal code, message and raw unit names the command formats', 'UNIT_NAME_SCREENED'],
  ['bin/lib/gate.ts', 'test/gate.test.mjs', 'the marked-unit refusal code and the message printed by gate record', 'UNIT_NAME_SCREENED'],
  ['bin/commands/gate.ts', 'test/gate.test.mjs', 'the marked-unit refusal line printed by gate record', 'give it a plain name; nothing recorded'],
  ['bin/commands/gate.ts', 'test/gate.test.mjs', 'the bad-verdict test checks the CLI usage line', 'rubric <lesson page>'],
  ['bin/lib/gate.ts', 'bin/lib/codex-review.ts', 'the shared wording for the marked-unit refusal', 'has a changed unit whose name cannot be printed as it is'],
  ['bin/lib/codex-review.ts', 'test/codex-review.test.mjs', 'the exact marked-unit refusal message', 'review draft has a changed unit whose name cannot be printed as it is; give it a plain name'],
  ['bin/lib/gate.ts', 'docs/REFERENCE.md', 'the ledger filename and the verdicts', '.research-vault-ledger.jsonl'],
  ['bin/lib/gate.ts', 'test/gate.test.mjs', 'each ledger line is one compact JSON object followed by a newline', /(?:JSON\.stringify\(row\) \+ '|\{"event":"fit","file":"draft\.md","verdict":"FITS"\})\\n'/],
  ['bin/lib/gate.ts', 'bin/lib/lesson-format.ts', "unitHashes depends on blockSpans returning the data-block names 'fact' and 'quiz' and their inner HTML offsets"],
  ['bin/lib/gate.ts', 'skills/research-claims-gate/SKILL.md', "changedCites's rules are restated: the changed units' citations, a changed row's section, the whole file's when none"],
  ['bin/lib/gate.ts', 'docs/REFERENCE.md', "changedCites's rules are restated: the changed units' citations, a changed row's section, the whole file's when none"],
  ['bin/commands/gate.ts', 'agents/claims-reviewer.md', "the 'changed units:' line the gate prints is the line the agent keys on", 'changed units:'],
  ['bin/commands/gate.ts', 'test/agent.test.mjs', 'the agent contract test runs gate evidence --changed and checks its printed prefix', 'changed units:'],
  ['bin/lib/codelinks.ts', 'agents/claims-reviewer.md', "the sym: unit name and the 'unit sym:<name> <file>:<start>-<end> <status>' line format", 'sym:'],
  ['bin/lib/codelinks.ts', 'skills/research-authoring/SKILL.md', 'the <id>@<key>=<version> link form and the stale reason tag', '<id>@<key>=<version>'],
  ['bin/lib/codelinks.ts', 'docs/REFERENCE.md', 'the Lua row of LANGS is quoted as the language example'],
  ['bin/lib/codelinks.ts', 'docs/REFERENCE.md', 'the languages section lists the shipped extensions from LANGS', '.zig'],
  ['bin/lib/codelinks.ts', 'README.md', 'the code-link language list from LANGS is repeated in prose'],
  ['bin/lib/codelinks.ts', 'docs/ADOPTING.md', 'the code-link language list from LANGS is repeated in prose'],
  ['bin/lib/projectconfig.ts', 'test/projectconfig.test.mjs', 'the versions file validation message', 'must be a relative path inside the repository with no .. segment'],
  ['bin/lib/projectconfig.ts', 'test/projectconfig.test.mjs', 'the refusal for a binding that is not a regular file', 'must be a regular file'],
  ['bin/lib/projectconfig.ts', 'test/projectconfig.test.mjs', 'the refusal for a binding over the read limit', 'larger than 1 MiB'],
  ['bin/lib/projectconfig.ts', 'test/stopgate.test.mjs', 'the Stop hook reports the refusal for a linked binding', 'must be a regular file'],
  ['bin/lib/projectconfig.ts', 'test/projectconfig.test.mjs', 'both reads and the check CLI refuse a non-object binding', 'must be a JSON object'],
  ['bin/lib/projectconfig.ts', 'test/projectconfig.test.mjs', 'binding sections with a wrong shape are refused', 'must be an object'],
  ['bin/lib/projectconfig.ts', 'test/projectconfig.test.mjs', 'defaults.topics rejects non-string items', 'defaults.topics must be an array of strings'],
  ['bin/lib/projectconfig.ts', 'test/projectconfig.test.mjs', 'references.globs rejects non-string items', 'references.globs must be an array of strings'],
  ['bin/lib/projectconfig.ts', 'test/projectconfig.test.mjs', 'gates.globs rejects non-string items', 'gates.globs must be an array of strings'],
  ['bin/lib/projectconfig.ts', 'test/projectconfig.test.mjs', 'unknown defaults name the enum and its allowed values in the binding refusal', /unknown (?:\$\{field\}|defaults\.domain):/],
  ['bin/lib/projectconfig.ts', 'test/check.test.mjs', 'the versions file validation message', 'must be a relative path inside the repository with no .. segment'],
  ['bin/commands/check.ts', 'test/check.test.mjs', 'the warning for a glob that matches no file', 'matched no file'],
  ['bin/commands/check.ts', 'test/check.test.mjs', 'the unverified mark on an ok row and the summary', ', unverified'],
  ['bin/commands/check.ts', 'docs/REFERENCE.md', 'the unverified mark on an ok row, the summary and the --json flag', ', unverified'],
  ['bin/commands/check.ts', 'test/check.test.mjs', 'the ambiguous mark on a URL row held by more than one active entry', 'ambiguous: '],
  ['bin/commands/check.ts', 'docs/REFERENCE.md', 'the ambiguous mark on a URL row held by more than one active entry', 'ambiguous: '],
  ['bin/commands/check.ts', 'test/check.test.mjs', 'the --json candidates field of an ambiguous URL row', 'candidates'],
  ['bin/commands/check.ts', 'docs/REFERENCE.md', 'the --json candidates field of an ambiguous URL row', 'candidates'],
  ['bin/lib/citations.ts', 'bin/commands/check.ts', 'the row fields unverified and candidates that checkCitations sets and check renders', 'candidates'],
  ['bin/lib/projectconfig.ts', 'bin/commands/check.ts', 'check slices off the original glob, so the quotedGlob refusal must begin with that glob as given', /quoted\.slice\(glob\.length\)|`\$\{quoted\} looks quoted; remove the quotes`/],
  ['bin/lib/projectconfig.ts', 'test/check.test.mjs', 'check prints the quoted-glob refusal', 'looks quoted; remove the quotes'],
  ['bin/lib/projectconfig.ts', 'test/projectscaffold.test.mjs', 'init --project prints the quoted-glob refusal', 'looks quoted; remove the quotes'],
  ['bin/lib/codelinks.ts', 'test/codelinks.test.mjs', 'the versions file path validation message', 'must be relative and contain no .. segment'],
  ['bin/lib/codelinks.ts', 'test/codelinks.test.mjs', 'the versions file containment message', 'resolves outside the repository'],
  ['bin/lib/manifest.ts', 'docs/REFERENCE.md', 'the manifest keys and entry fields listed under "Reading the graph from outside"'],
  ['bin/commands/check.ts', 'docs/REFERENCE.md', 'the check --json keys and row fields listed under "Reading the graph from outside"', '--json'],
  ['bin/commands/gate.ts', 'skills/research-claims-gate/SKILL.md', "the 'changed units:' line gate evidence prints is quoted", 'changed units:'],
  ['bin/commands/gate.ts', 'skills/research-claims-gate/SKILL.md', "the 'review hash:' line gate evidence prints is kept for gate record --expect", 'review hash:'],
  ['bin/commands/gate.ts', 'skills/research-claims-gate/SKILL.md', 'gate record takes the review hash with --expect', '--expect'],
  ['bin/commands/gate.ts', 'docs/REFERENCE.md', "the 'review hash:' line gate evidence prints and its --json field are described", 'review hash:'],
  ['bin/commands/gate.ts', 'docs/REFERENCE.md', 'the --expect flag of gate record and its exit codes are described', '--expect'],
  ['bin/commands/gate.ts', 'docs/CODEX.md', "the 'review hash:' value is passed to gate record --expect after a Codex review", 'review hash:'],
  ['bin/lib/gate.ts', 'docs/REFERENCE.md', "a row recorded without --expect carries the 'manual' field, which no verdict check reads", 'manual'],
  ['bin/lib/fill.ts', 'skills/research-claims-gate/SKILL.md', 'the seven fill results and the --fill/--ack-data-egress form are written out', 'version-floating'],
  ['bin/lib/fill.ts', 'skills/research-verify/SKILL.md', "the 'filled:' note prefix of a fill's row is named", 'filled:'],
  ['bin/lib/fill.ts', 'SECURITY.md', 'the file types --content-file takes and the 200-character floor are restated', '--content-file'],
  ['hooks/stop-gate.ts', 'skills/research-claims-gate/SKILL.md', "the hook names the skill and the 'gate record <file> PASS|MERIT' form", 'gate record'],
  ['hooks/hooks.json', 'docs/REFERENCE.md', "'Claude Code hooks' and their names", 'pre-web'],
  ['.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', 'the plugin name'],
  ['.claude-plugin/plugin.json', 'package.json', 'the version (test/manifests.test.mjs)'],
  ['package.json', 'docs/ADOPTING.md', 'the adopter CI clone pins the plugin version tag', /^(?:  "version": "0\.17\.2",|      - run: git clone --depth 1 --branch v0\.17\.2 \S+ \S+)$/m],
  ['docs/REFERENCE.md', 'docs/ADOPTING.md', 'the adopter guide repeats the seven qualified Claude Code wrapper names', /(?:\/research-vault:`: `|`(\/research-vault:))research-init`.*`\1research-search`.*`\1research-related`.*`\1research-lint`.*`\1research-compile`.*`\1research-obsidian`.*`\1research`/],
  ['skills/research-authoring/SKILL.md', 'docs/ADOPTING.md', 'the adopter guide names the skill that runs check and capture', /`check`, `capture`.*have no wrapper.*`node` launcher.*`research-authoring`|\.mjs" capture --type[\s\S]*?\.mjs" check "<file/],
  ['skills/research-claims-gate/SKILL.md', 'docs/ADOPTING.md', 'the adopter guide names the skill that runs gate', /`gate`, have no wrapper.*`node` launcher.*`research-claims-gate`|Run `gate evidence <draft>/],
  ['.claude-plugin/plugin.json', 'skills/research-claims-gate/SKILL.md', 'the research-vault: dispatch prefix is the plugin name'],
  ['.claude-plugin/plugin.json', 'skills/research-teach/SKILL.md', 'the research-vault: dispatch prefix is the plugin name'],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/assets/quiz.d.ts', 'the declaration describes the runtime exports and their types'],
  ['skills/research-teach/assets/quiz.js', 'bin/lib/serve-file.ts', 'the navigation bar: navHtml builds the same nav.lesson-nav and its three links for pages that do not load quiz.js, and renderNav builds it on a lesson page; given the index and a lesson id, navHtml also builds the previous, line N of M and next entries renderNav builds (classes, arrows, pathPosition), for an exported lesson', 'lesson-nav'],
  ['skills/research-teach/assets/quiz.js', 'bin/lib/teach-server.ts', 'the /lessons.json and POST /attempt routes, the {id,score,total} shape and the lines, line fields read by pathPosition; the results file resultsFile writes and importAttempts reads: format research-vault-attempts, version 1, workspace, and the attempt keys lesson, answers, at, total, wrong; exportPage writes data-export (workspaceKey, which quiz.js reads as the storage key and resultsFile workspace) and data-lesson on <body>, and ships quiz.js with each line-initial export removed, so quiz.js must hold no import and no other export form; with the brand dividers key, each divider entry in the lessons of /lessons.json carries the id that neighbours reads and the title and path that renderNav and navHtml read', '/lessons.json'],
  ['skills/research-teach/assets/quiz.js', 'bin/lib/teach-pages.ts', 'the /lessons.json and POST /attempt routes, the {id,score,total} shape and the lines, line fields read by pathPosition; the results file resultsFile writes and importAttempts reads: format research-vault-attempts, version 1, workspace, and the attempt keys lesson, answers, at, total, wrong; exportPage writes data-export (workspaceKey, which quiz.js reads as the storage key and resultsFile workspace) and data-lesson on <body>, and ships quiz.js with each line-initial export removed, so quiz.js must hold no import and no other export form; with the brand dividers key, each divider entry in the lessons of /lessons.json carries the id that neighbours reads and the title and path that renderNav and navHtml read', '/lessons.json'],
  ['skills/research-teach/assets/quiz.js', 'bin/lib/teach.ts', 'the results file format name', 'research-vault-attempts'],
  ['skills/research-teach/assets/quiz.js', 'bin/lib/lesson-format.ts', 'one attempt order: mergeQuizzes and lessonItems both put the predict item first (item 0), then the quiz items', 'lessonItems'],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/LESSON-FORMAT.md', "the 'recorded <id>: <score>/<total>' and terminal strings, the Correct and Not this one marks, the role and aria-disabled attributes and the predict item 0 merge are quoted", 'Not this one'],
  ['bin/lib/cast.ts', 'skills/research-teach/LESSON-FORMAT.md', "the Replays section restates PLAYER_FILES's two sha256 values and the version", '752c9b528b664f5b16f27c68ba22fc7973d1d6063a1c3e4795a4c8015943acf6'],
  ['bin/lib/secrets.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the Replays section names the five token shapes and their kinds', /['`]aws-access-key['`][\s\S]*['`]github-token['`][\s\S]*['`]slack-token['`][\s\S]*['`]jwt['`][\s\S]*['`]private-key['`]/],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the course secret finding', 'LESSON_SECRET'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the warning for a file skipped at the secret check cap', 'WARN_SECRET_FILE_TOO_LARGE'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the page attribute that marks a made-up token', 'data-example-secret'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the warning when the secret check cannot read an input', 'WARN_SECRET_FILE_UNREADABLE'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the warning when the secret check cannot read an input', 'WARN_SECRET_FILE_UNREADABLE'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'the warning when the secret check cannot read an input', 'WARN_SECRET_FILE_UNREADABLE'],
  ['bin/lib/lesson.ts', 'skills/research-teach/SKILL.md', 'the page attribute that marks a made-up token', 'data-example-secret'],
  ['bin/lib/lesson.ts', 'SECURITY.md', 'the course secret check scope, cap and finding', 'LESSON_SECRET'],
  ['bin/lib/lesson.ts', 'SECURITY.md', 'the page attribute that marks a made-up token', 'data-example-secret'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the course secret check scope, cap and findings', 'WARN_SECRET_FILE_TOO_LARGE'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the page attribute that marks a made-up token', 'data-example-secret'],
  ['bin/lib/lesson.ts', 'CHANGELOG.md', 'the S.1a entry names the marker and scope', 'data-example-secret'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'the secret scan names the line and kind or name and warns when it skips a large file', 'WARN_SECRET_FILE_TOO_LARGE'],
  ['bin/lib/lesson.ts', 'test/teach-cast.test.mjs', 'a replay example suppresses the course finding and the replay finding', 'data-example-secret'],
  ['bin/lib/teach-export.ts', 'test/teach-export.test.mjs', 'the secret refusal names the path and kind or environment name', /secret (?:\$\{nameOf\(path\)\}|lessons\/0002-two\.html):/],
  ['bin/lib/secrets.ts', 'test/secrets.test.mjs', 'the matcher test pins the token kind and the returned index', 'aws-access-key'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'block names (with complete, predict, connect and scaffold), ASKING_BLOCKS for reading courses, MAX_INTRODUCES, QUIZ_MIN_ITEMS, QUIZ_SPREAD_MAX, and WARN_CONNECT_LEAD named', /['`]quiz['`], ['`]predict['`], ['`]connect['`], ['`]complete['`](?:,| and) ['`]step['`]/],
  ['bin/lib/lesson-format.ts', 'skills/research-teach/LESSON-FORMAT.md', 'FOLLOWUP is the fixed sentence in the followup block', 'You can ask follow-up questions in the terminal.'],
  ['bin/lib/lesson-format.ts', 'skills/research-teach/LESSON-FORMAT.md', 'CONNECT_LEAD is the fixed opening sentence in the connect block', 'Type your answer to Claude Code in the terminal, in a few sentences:'],
  ['bin/lib/lesson-format.ts', 'test/lesson-format.test.mjs', 'the lesson file name test pins the extensionless id and the four-digit number'],
  ['bin/lib/teach-export.ts', 'skills/research-teach/LESSON-FORMAT.md', "EXPORT_TEXT's two replacements for FOLLOWUP and CONNECT_LEAD and MENTION_RE's three phrases are quoted in the connect rules", 'You can ask your instructor follow-up questions.'],
  ['bin/lib/lesson.ts', 'skills/research-teach/assets/lesson.css', 'the [data-block=...] selectors name the same blocks, complete, predict, connect and scaffold among them, each in the two-column span list', 'data-block'],
  ['bin/lib/lesson-format.ts', 'skills/research-teach/assets/lesson.css', 'blockSpans and the stylesheet use the same attribute to identify lesson blocks', 'data-block'],
  ['skills/research-teach/LESSON-FORMAT.md', 'bin/lib/lesson.ts', 'the shape table: the Shapes section is SHAPES (shape names, required middle blocks in order, the frame; the scaffold of a project is optional and not in SHAPES) and states the LESSON_SHAPE_UNKNOWN, LESSON_SHAPE_BLOCK_MISSING, LESSON_SHAPE_MISMATCH, LESSON_COMPLETE_NOT_WORKED, LESSON_PREDICT_INVALID and LESSON_PLAN_NO_ELEMENTS rules', 'SHAPES'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'a quiz item with numeric why is reported by the lesson linter and the CLI', 'needs one non-empty why per option'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'a withheld mark only in an attribute uses the missing command finding', 'complete block has no <pre> command with'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'blank and non-text quiz options use the option count finding', 'QUIZ_OPTION_COUNT'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'an index equal to the option count uses the correct range finding', 'QUIZ_CORRECT_RANGE'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'an inherited folder mapping still gives the type folder finding', 'TYPE_FOLDER'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'store lint passes the frontmatter error message through the parse finding', "'PARSE'"],
  ['bin/lib/frontmatter.ts', 'test/lesson.test.mjs', 'store lint reports the parser message for unclosed frontmatter', 'missing or malformed frontmatter'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'path candidates quotes topic filters as search commands', 'search --topic'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'path candidates retains both reasons for a pooled and linked entry', "'uncited'"],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', "the checked-task file, check instruction, requirement text and experiment rules", 'does not hold the text of requirement'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the task block command and disclosure findings', 'LESSON_TASK_SOLUTION'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the task block command and disclosure findings', 'LESSON_TASK_SOLUTION'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the task order finding covers debrief before task and a lab outside the space between task and debrief', 'LESSON_TASK_ORDER'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the task order finding covers debrief before task and a lab outside the space between task and debrief', 'LESSON_TASK_ORDER'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', "the block order finding compares the shape's middle blocks that are present with their order in SHAPES", 'LESSON_BLOCK_ORDER'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', "the block order finding compares the shape's middle blocks that are present with their order in SHAPES", 'LESSON_BLOCK_ORDER'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', "the block order finding compares the shape's middle blocks that are present with their order in SHAPES", 'LESSON_BLOCK_ORDER'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', "the task step findings read each item of the task block's numbered list: one action, then a data-expect element", 'LESSON_STEP_OVERLOADED'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', "the task step findings read each item of the task block's numbered list: one action, then a data-expect element", 'LESSON_STEP_OVERLOADED'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', "the task step findings read each item of the task block's numbered list: one action, then a data-expect element", 'LESSON_STEP_OVERLOADED'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', "the task step findings read each item of the task block's numbered list: one action, then a data-expect element", 'LESSON_STEP_NO_EXPECT'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', "the task step findings read each item of the task block's numbered list: one action, then a data-expect element", 'LESSON_STEP_NO_EXPECT'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', "the task step findings read each item of the task block's numbered list: one action, then a data-expect element", 'LESSON_STEP_NO_EXPECT'],
  ['skills/research-teach/assets/lesson.css', 'skills/research-teach/LESSON-FORMAT.md', "the marker of a task step's expected result, which the stylesheet puts on its own line", 'data-expect'],
  ['bin/lib/task.ts', 'skills/research-teach/LESSON-FORMAT.md', "resetTask's problem line on stderr: the code's template and the format's NNNN form", /teach reset: (?:\$\{lessonNumber\}|NNNN): /],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "resetTask's problem line on stderr: the code's template and the reference's NNNN form", /teach reset: (?:\$\{lessonNumber\}|NNNN): /],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', 'the teach reset usage', 'reset <N> [workspace]'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', 'section 1 writes the ./reset wrapper that runs teach reset', 'teach reset'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', "the closed content finding covers a details without open and a hidden element, except a checked task's solution and requirement hints", 'LESSON_CONTENT_CLOSED'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', "the closed content finding covers a details without open and a hidden element, except a checked task's solution and requirement hints", 'LESSON_CONTENT_CLOSED'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', "the closed content finding covers a details without open and a hidden element, except a checked task's solution and requirement hints", 'LESSON_CONTENT_CLOSED'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the step prompt finding, after which the tool rule reads the rest of the line', 'LESSON_STEP_PROMPT'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the step prompt finding, after which the tool rule reads the rest of the line', 'LESSON_STEP_PROMPT'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'the step prompt finding, after which the tool rule reads the rest of the line', 'LESSON_STEP_PROMPT'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the advisory for a complete block with no output after its command', 'WARN_COMPLETE_NO_OUTPUT'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the advisory for a complete block with no output after its command', 'WARN_COMPLETE_NO_OUTPUT'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'the advisory for a complete block with no output after its command', 'WARN_COMPLETE_NO_OUTPUT'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the advisory for an example command with no output line', 'WARN_EXAMPLE_NO_OUTPUT'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the advisory for an example command with no output line', 'WARN_EXAMPLE_NO_OUTPUT'],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'the advisory for an example command with no output line', 'WARN_EXAMPLE_NO_OUTPUT'],
  ['bin/lib/lesson.ts', 'test/teach.test.mjs', 'the CLI lint test prints the example output advisory for the bad fixture lesson', 'has no output line; show the output unless the command prints nothing'],
  ['bin/lib/teach.ts', 'test/lesson.test.mjs', 'missionPrefs names the kinds of course in its message for a Depth: bullet that courseKind does not read', 'is not "Depth: <value>" with one of'],
  ['bin/lib/teach.ts', 'skills/research-teach/SKILL.md', 'the Depth: values courseKind reads are the three of interview item 3 and the three older ones it names', 'explain it with a diagram'],
  // Stage D: the mastery chain (serves:, Proof levels, quiz tests, the connect model answer).
  ...['WARN_SUCCESS_UNSERVED', 'WARN_PATH_SERVES_UNKNOWN'].flatMap<Coupling>(literal => ['skills/research-teach/PATH-FORMAT.md', 'docs/REFERENCE.md', 'test/lesson.test.mjs'].map<Coupling>(endpoint =>
    ['bin/lib/lesson.ts', endpoint, 'the advisory codes for a success line no path line serves and a serves: value that names no success line', literal])),
  ...['WARN_PROOF_MISSING', 'WARN_PROOF_LEVEL', 'WARN_PROOF_UNPROVABLE'].flatMap<Coupling>(literal => ['skills/research-teach/MISSION-FORMAT.md', 'docs/REFERENCE.md', 'test/lesson.test.mjs'].map<Coupling>(endpoint =>
    ['bin/lib/lesson.ts', endpoint, 'the advisory codes for the Proof section of MISSION.md', literal])),
  ...['WARN_QUIZ_TESTS_MISSING', 'WARN_QUIZ_TESTS_UNKNOWN', 'WARN_CONNECT_NO_ANSWER'].flatMap<Coupling>(literal => ['skills/research-teach/LESSON-FORMAT.md', 'docs/REFERENCE.md', 'test/lesson.test.mjs'].map<Coupling>(endpoint =>
    ['bin/lib/lesson.ts', endpoint, 'the advisory codes for a quiz item\'s tests key and a connect block with no model answer', literal])),
  ['bin/lib/lesson-format.ts', 'skills/research-teach/PATH-FORMAT.md', 'readPath reads the serves: field the path format gives', 'serves:'],
  ['bin/lib/lesson-format.ts', 'skills/research-teach/SKILL.md', 'the path-planning paragraph says to fill in the serves: field readPath reads', 'serves:'],
  ['bin/lib/teach.ts', 'skills/research-teach/MISSION-FORMAT.md', 'PROOF_LEVELS are the three levels the mission format gives, in rising order', /explain[`']?, [`']?apply[`']?(?:,| and| or) [`']?do\b/],
  ['bin/lib/teach.ts', 'skills/research-teach/SKILL.md', 'the read-back after item 5 sets one of PROOF_LEVELS for each success line and writes it under the Proof heading missionProof reads', /explain[`']?, [`']?apply[`']?(?:,| and| or) [`']?do\b/],
  ['bin/lib/teach.ts', 'test/lesson.test.mjs', 'missionProof names the form and the levels in its message for a Proof bullet it does not read', 'with the number of a success line and one of'],
  ['bin/lib/teach-pages.ts', 'docs/REFERENCE.md', 'proofText is the proof: line of teach next and teach progress', 'proof: '],
  ['bin/lib/teach-pages.ts', 'test/teach.test.mjs', 'the tests pin the proof: line of teach next and teach progress and the list on the progress page', 'not yet'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', 'teach next prints the unserved success lines', 'unserved: '],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'teach next prints the unserved success lines', 'unserved: '],
  ['bin/lib/lesson.ts', 'bin/lib/gate.ts', 'a quiz item\'s tests value numbers the fact paragraphs as unitHashes numbers the fact units, from 0', 'fact:'],
  // Stage E: the depth check (the plan's Inventory part, teach depth, the depth reader).
  ...['LESSON_PLAN_NO_INVENTORY', 'LESSON_INVENTORY_LINE', 'LESSON_INVENTORY_NO_LINE', 'LESSON_INVENTORY_OWED'].flatMap<Coupling>(literal => ['skills/research-teach/LESSON-FORMAT.md', 'docs/REFERENCE.md', 'test/lesson.test.mjs'].map<Coupling>(endpoint =>
    ['bin/lib/lesson.ts', endpoint, 'the codes for the Inventory part of a plan and the deferral chain', literal])),
  ...['skills/research-teach/LESSON-FORMAT.md', 'skills/research-teach/SKILL.md', 'agents/depth-reader.md', 'docs/REFERENCE.md'].map<Coupling>(endpoint =>
    ['bin/lib/inventory.ts', endpoint, 'parseInventory reads the inventory line the format gives: five fields, the four kinds and the four marks', 'fact|step|edge|caveat']),
  ['bin/lib/inventory.ts', 'test/lesson.test.mjs', 'the tests pin the message for an inventory line that is not of the form', 'it needs five fields'],
  ...['agents/depth-reader.md', 'docs/REFERENCE.md', 'test/teach.test.mjs'].map<Coupling>(endpoint =>
    ['bin/commands/teach.ts', endpoint, 'teach depth prints the prompt form the depth reader is told to expect', 'Entries (read ONLY these vault entries):']),
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', 'section 5 runs teach depth and reads (none) under Entries; section 6 reads owed: none', /(?=[\s\S]*teach depth)[\s\S]*owed: none/],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the usage line includes the depth command', 'depth <workspace> <lesson id or number>'],
  ...['docs/REFERENCE.md', 'skills/research-teach/LESSON-FORMAT.md', 'test/teach.test.mjs'].map<Coupling>(endpoint =>
    ['bin/commands/teach.ts', endpoint, 'teach next prints the items owed to a path line', 'owed: line ']),
  ['agents/depth-reader.md', 'skills/research-teach/SKILL.md', 'section 5 dispatches the depth reader with the output of teach depth and acts on its verdict', 'VERDICT: INCOMPLETE'],
  ['agents/depth-reader.md', 'skills/research-teach/LESSON-FORMAT.md', 'the four states the depth reader gives a here item', /Open, Weakened, Hidden or Missing|`Weakened`/],
  ['bin/lib/lesson.ts', 'agents/depth-reader.md', 'the depth reader counts as closed on purpose what the lint lets stay closed: a task\'s solution; and never the model answer of a connect prompt', /(?=[\s\S]*data-solution)[\s\S]*data-answer/],
  ['docs/CODEX.md', 'agents/depth-reader.md', 'the Codex guide says the depth reader has no Codex definition', /depth[- ]reader/],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the closed model answer LESSON_CONTENT_CLOSED exempts inside a connect block', 'data-answer'],
  ['bin/lib/lesson.ts', 'skills/research-teach/SKILL.md', 'step 5 puts the model answer of a connect prompt in the element the lint exempts', 'data-answer'],
  ['bin/lib/lesson.ts', 'agents/lesson-reader.md', 'the reader leaves out what the lint lets stay closed: hints, the solution and the model answer of a connect prompt', /closed model answer of a `connect` prompt|data-answer/],
  ['bin/lib/lesson.ts', 'test/lesson.test.mjs', 'the task lint tests check the messages for a lab on either side of the required position', /(?=[\s\S]*lab stands before task)[\s\S]*lab stands after debrief/],
  ['bin/lib/rubric.ts', 'skills/research-teach/SKILL.md', 'task-checked requires the task shape on a regular Tasks course line with a task environment', 'task-checked'],
  ['bin/lib/rubric.ts', 'skills/research-teach/MISSION-FORMAT.md', 'the task shape requires a Task environment bullet with a value', /task environment/i],
  ['bin/lib/serve-file.ts', 'skills/research-teach/LESSON-FORMAT.md', 'an exported task lab directs the learner to run the check in the original workspace', /original (?:course folder|workspace)/],
  ['bin/lib/serve-file.ts', 'docs/REFERENCE.md', 'an exported task lab directs the learner to run the check in the original workspace', /original (?:course folder|workspace)/],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the TASK_REQUIREMENTS_INVALID code, on the requirements file, for its problems, an unknown record and a read that names nothing', 'TASK_REQUIREMENTS_INVALID'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the TASK_REQUIREMENTS_INVALID code of teach lint', 'TASK_REQUIREMENTS_INVALID'],
  ['bin/lib/task.ts', 'skills/research-teach/LESSON-FORMAT.md', "the Checked task section states parseChecker's line forms and problems and reportLines's lines; the literal matches reportLines's FAIL line in the code and FAIL <id>: in the format", /FAIL (?:\$\{requirement\.id\}: |<id>: <text>)/],
  ['bin/lib/task-requirements.ts', 'skills/research-teach/LESSON-FORMAT.md', "the Checked task section states readRequirements's keys and limits", 'one or more'],
  ['bin/lib/task.ts', 'skills/research-teach/LESSON-FORMAT.md', "reportLines's last line with hints held back", 'hints: ./check --hints'],
  ['bin/lib/task.ts', 'SECURITY.md', "Local writers names teach check's scripts and the certification run's state file", '.teach-certify.json'],
  ['bin/lib/task.ts', 'skills/research-teach/LESSON-FORMAT.md', "readRequirements's and parseChecker's words for LAB_TEXT_BAD_RE", 'control, line-separator or bidi character'],
  ['bin/lib/task-requirements.ts', 'skills/research-teach/LESSON-FORMAT.md', "readRequirements's and parseChecker's words for LAB_TEXT_BAD_RE", 'control, line-separator or bidi character'],
  ['bin/lib/task.ts', 'skills/research-teach/SKILL.md', "section 3 states the checker's output form and run.sh's ./check --dry-run --hints N; section 1 writes the ./check wrapper that runs teach check", './check'],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "the teach check section quotes reportLines's lines and runChecker's and parseChecker's problems", /stop\(pgid, `output past \$\{LAB_OUTPUT_MAX \/ MIB\} MiB`\)|\(`output past 1 MiB`\)/],
  ['bin/lib/task.ts', 'SECURITY.md', 'the certification state refusal is quoted', 'cannot use as a regular workspace state file. Remove it by hand.'],
  ['bin/lib/task.ts', 'SECURITY.md', 'the checker announcement is quoted', /check: evidence\/(?:\$\{lessonNumber\}|NNNN)\/check\.sh/],
  ['bin/lib/task.ts', 'test/teach-task.test.mjs', 'the checker announcement on standard error', 'check: evidence/${lessonNumber}/check.sh'],
  ['bin/lib/task.ts', 'bin/commands/teach.ts', 'endRun passes the environment and signal source to the command checker that writes the announcement synchronously', /checker\(ws, lessonNumber, env, signals\)|checker: checkWithAnnouncement/],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', 'the teach check usage', 'check [--dry-run] [--hints] <N> [workspace]'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', "next's answered: line, after review-failed:", 'answered:'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', "next's answered: line, which section 4 names", 'answered:'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', "teach attempt add's --answered flag and its all value", '--answered'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', 'the skill records an answer with teach attempt add --answered', '--answered'],
  ['bin/lib/teach.ts', 'docs/REFERENCE.md', "taskSummary's answered form: the code's template and the docs' <ids> form", /answered (?:\$\{attempt\.answered|<ids>)/],
  ['bin/lib/teach.ts', 'docs/REFERENCE.md', "taskSummary's certification form: the code's template and the docs' <ok> form", /certification (?:\$\{passed\.length\}|<ok>) of /],
  ['bin/lib/teach.ts', 'docs/REFERENCE.md', "taskSummary's not reached part, also teach check's word for an unreached requirement", 'not reached'],
  ['bin/lib/task.ts', 'schema/teach.schema.json', "checkAttempt's and answeredAttempt's fields are the attempt fields the schema orders", 'unreached'],
  ['bin/lib/teach.ts', 'schema/teach.schema.json', 'isTaskAttempt reads the tested list the schema orders', 'tested'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', "teach check's problem line on stderr: the code's template and the docs' NNNN form", /teach check: (?:\$\{lessonNumber\}|NNNN): /],
  ['bin/lib/task.ts', 'skills/research-teach/SKILL.md', "D8's state file: the run's start creates it and the skill adds it to .gitignore and the workspace table", '.teach-certify.json'],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "D8's state file and its keys, and the file an end renames it to", '.teach-certify.ending.json'],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "openLine, teach next's line for an open run", 'certification: open'],
  ['bin/lib/task.ts', 'skills/research-teach/SKILL.md', "openLine, teach next's line for an open run, which the skill reads", 'certification: open'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', "teach next's grade line for the latest run: the code's template and the docs' <run id> form", /certification: (?:\$\{screenText\(grade\.id\)\}|<run id>) /],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the finished certification grade line includes the stored lesson prefix', /certification: (?:\$\{screenText\(grade\.id\)\}|c-20010101-100000) /],
  ['bin/lib/escape.ts', 'test/teach.test.mjs', 'the finished certification grade line checks the unreadable value marker', '(unreadable value)'],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "endRun's grade line: the code's template and the docs' <ok> form", /grade: (?:\$\{ok\}|<ok>) of (?:\$\{total\}|<total>) requirements/],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "endRun's pass line: the code's template and the docs' <P> form", /pass line (?:\$\{runState\.pass\}|<P>)%: /],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "endRun's time line over a limit", 'over the limit of'],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "the open run's tail, on runLine, the start's refusal and the end's problem line", 'end: ./check --certify; drop: ./check --cancel'],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "startRun's line for a setup that does not exit 0", 'no run started; scopes already reset:'],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "endRun's refusal of a run dropped or replaced during its checks", 'was dropped or replaced while it was being checked; nothing recorded'],
  ['bin/lib/task.ts', 'test/teach-task.test.mjs', "endRun's refusal of a run dropped or replaced during its checks", 'was dropped or replaced while it was being checked; nothing recorded'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', "the refusal of --hints while a run holds them back", 'hints are held back in certification run'],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "cancelRun's line for an end that did not finish", 'attempts of the run may be recorded'],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "cancelRun's line for a dropped run", 'nothing was recorded'],
  ['bin/lib/task.ts', 'test/teach-task.test.mjs', "cancelRun's line when the dropped state has a run id", /dropped certification run (?:\$\{id\}|c-20260101-000000); nothing was recorded/],
  ['bin/lib/task.ts', 'docs/REFERENCE.md', "startRun's lines on the ways to end", 'drop, recording nothing: ./check --cancel'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', 'the certification run usage', 'check --start <N>... [--minutes <M>] [--pass <P>] [--no-hints] [workspace]'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', 'the --start flag the skill gives the learner', 'check --start <N>'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', 'the --certify flag the skill names', 'check --certify'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', 'the --cancel flag the skill names', 'check --cancel'],
  ['skills/research-teach/SKILL.md', 'docs/REFERENCE.md', "the ./check wrapper's second line, which the skill writes and the teach check section gives a learner with no agent", /exec node "(?:\$\{CLAUDE_PLUGIN_ROOT\}|<plugin>)\/bin\/research-vault\.mjs" teach check "\$@"/],
  ['bin/commands/teach.ts', 'skills/research-teach/LESSON-FORMAT.md', "teach check's problem line on stderr: the code's template and the format's NNNN form", /teach check: (?:\$\{lessonNumber\}|NNNN): /],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', "teach check's problem line on stderr, named for run.sh's check code 2: the code's template and the skill's NNNN form", /teach check: (?:\$\{lessonNumber\}|NNNN): /],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', "the read-only allowlist, deny list and redirection rule of the Checked task section's safety rule 2 are TASK_READ_ONLY, TASK_DENY and the redirect test WARN_TASK_CHECK_MUTATES checks", 'api-resources'],
  ['bin/lib/lesson.ts', 'test/fixtures/teach/lessons/0004-tool-fxctl.html', 'the shape table: the tool fixture (data-shape, data-teaches, complete) lints clean against SHAPES; its plan has an Elements part', 'data-shape'],
  ['test/fixtures/teach/assets/fxctl.cast', 'test/fixtures/teach/lessons/0004-tool-fxctl.html', 'the example block replays the cast, and the <pre> after its data-cast element is teach cast transcript of the cast: record the cast again and paste its transcript again', '$ fxctl run 7'],
  ['bin/lib/lesson.ts', 'test/fixtures/teach/lessons/0005-diagnose-fx.html', 'the shape table: the diagnose fixture (predict with one item) lints clean against SHAPES; its plan has an Elements part', 'data-shape'],
  ['bin/lib/lesson.ts', 'test/fixtures/teach/lessons/0006-project-fx.html', 'the shape table: the project fixture (an optional scaffold, then step) lints clean against SHAPES; its plan has an Elements part', 'data-shape'],
  ['bin/lib/lesson.ts', 'test/fixtures/teach/lessons/0007-task-fx.html', 'the task fixture has closed disclosures and lints clean as a checked task', 'data-shape'],
  ['test/fixtures/teach/evidence/0007/requirements.json', 'test/fixtures/teach/lessons/0007-task-fx.html', 'the task block quotes the prediction and output requirement texts from the JSON', 'contains the predicted value of fx for input 8.'],
  ['test/fixtures/teach/evidence/0007/run.sh', 'test/fixtures/teach/evidence/0007/PLAN.md', 'the plan quotes the reference run with its dry-run check command and the reset', './check --dry-run --hints 7'],
  ['bin/lib/rubric.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the hint attribute identifies the requirement id the hints rubric line counts', 'data-hint'],
  ['skills/research-teach/LESSON-FORMAT.md', 'skills/research-teach/assets/lesson.css', "the block label list: the Blocks table's Label column is each block's ::before content"],
  ['skills/research-teach/LESSON-FORMAT.md', 'skills/research-teach/assets/lesson.css', 'fact and example span from 1100px, so the format may say below and above between them', '1100px'],
  ['skills/research-teach/assets/reading.html', 'skills/research-teach/LESSON-FORMAT.md', 'the reading page explains every label of the Blocks table, one data-block section per label', 'say it back'],
  ['bin/lib/teach-pages.ts', 'skills/research-teach/assets/reading.html', 'indexHtml links the reading page at /assets/reading.html by its title; teach export ships this page, so it must name no place to answer or ask that MENTION_RE matches', 'How to read a lesson'],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/assets/reading.html', 'the navigation bar links the reading page at /assets/reading.html as How to read', 'How to read'],
  ['skills/research-teach/LESSON-FORMAT.md', 'bin/lib/lesson.ts', 'the figure constants: a 440-unit viewBox, 14-unit labels and 40-character labels are FIGURE_VIEWBOX_MAX, FIGURE_LABEL_MIN and FIGURE_LABEL_MAX', /\b440\b/],
  ['bin/lib/lesson.ts', 'skills/research-teach/assets/lesson.css', 'the figure constants: FIGURE_VIEWBOX_MAX 440 units draws at scale 1 at the figure svg min-width 27.5rem (440px)', /\b440\b/],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'TIME_WORDS is written out in the Prose section', 'nowadays'],
  ['bin/lib/lesson.ts', 'skills/research-teach/MISSION-FORMAT.md', 'the Floor, Known tools, Known terms and New to me headings are parsed', 'New to me'],
  ['bin/lib/lesson-format.ts', 'skills/research-teach/README-FORMAT.md', 'README_SECTIONS are the five ## headings of the template, in order', 'Before you start'],
  ['bin/lib/lesson.ts', 'skills/research-teach/README-FORMAT.md', 'the lint reads the README_SECTIONS headings case-insensitively'],
  ['bin/lib/lesson.ts', 'skills/research-teach/README-FORMAT.md', 'What lint checks names README_TERM_NOT_INTRODUCED, WARN_README_EVIDENCE_LINK and WARN_README_SECTION_MISSING and what each reads', 'WARN_README_EVIDENCE_LINK'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the teach section names the README lint codes and WARN_CONNECT_LEAD with CONNECT_LEAD', 'README_TERM_NOT_INTRODUCED'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the teach lint section lists ASKING_BLOCKS for reading courses', /['`]quiz['`], ['`]predict['`], ['`]connect['`], ['`]complete['`](?:,| or) ['`]step['`]/],
  ['bin/lib/lesson-format.ts', 'docs/REFERENCE.md', 'the teach section quotes CONNECT_LEAD for lint and export', 'Type your answer to Claude Code in the terminal, in a few sentences:'],
  ['bin/lib/lesson.ts', 'SECURITY.md', 'Scripts in workspace pages names the lint warning for a script that is not the plugin\'s', 'WARN_LESSON_OWN_SCRIPT'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the teach lint row names the warning for a script that is not the plugin\'s', 'WARN_LESSON_OWN_SCRIPT'],
  ['bin/lib/codelinks.ts', 'SECURITY.md', 'Repository bindings quotes VERSION_HIDDEN, the marker for a captured value that is not a version', '(hidden: not a version)'],
  ['bin/lib/resolve.ts', 'SECURITY.md', 'Repository bindings lists the characters SHELL_SPECIAL_RE refuses in a vault path a binding names and the end of the refusal', 'Rename the folder, or pass --vault to the command.'],
  ['bin/commands/check.ts', 'SECURITY.md', 'the check and binding globs bullet quotes the line for a binding glob whose matches are all outside', 'matched only files outside the repository, which check leaves alone'],
  ['bin/lib/teach-pages.ts', 'skills/research-teach/README-FORMAT.md', "readmeDraft's output is stated: the two tables' columns, (no Project: line), (review), the lessons/files/<directory>/ cell and the no-lab line", '(no Project: line)'],
  ['bin/lib/teach-export.ts', 'skills/research-teach/README-FORMAT.md', 'the How to take it body in an exported index.html is quoted in both forms: LESSON_ORDER for a reading course and EXPORT_TEXT.howToTake otherwise', 'Open the lessons below in order.'],
  ['agents/lesson-reader.md', 'skills/research-teach/SKILL.md', 'section 5 dispatches the reader with the README path for its README mode', 'README mode'],
  ['agents/lesson-reader.md', 'skills/research-teach/README-FORMAT.md', 'the Gated like a lesson rule names the reader in README mode', 'README mode'],
  ['bin/lib/teach-pages.ts', 'docs/REFERENCE.md', "the teach section restates readmeDraft's output: (no Project: line), (review), the lab rows and the no-lab line, and states what markdownHtml renders on / and its escaping and link rule, and importAttempts's results file keys, checks and file:, attempt <n>:, skipped, changed and recorded lines", '(no Project: line)'],
  ['bin/lib/teach-export.ts', 'docs/REFERENCE.md', "the teach section states exportWorkspace's file set, exportPage's rewrites including EXPORT_TEXT's follow-up and connect sentences, the How to take it body (LESSON_ORDER for a reading course and EXPORT_TEXT.howToTake otherwise), MENTION_RE (what pageText and markdownText leave for it) and the not gated, ungated, skipped, mention, unknown-source, case-collision and source lines", 'Open the lessons below in order.'],
  ['bin/lib/lesson.ts', 'skills/research-teach/PATH-FORMAT.md', 'PATH_AFTER_FORWARD, PATH_AFTER_CYCLE, PATH_PROJECT_AFTER and WARN_PATH_TERM_UNPLANNED are named; the after: proposal rule of teach path edges, which skips Project: lines, and the inner fringe that counts a Project: line as a review are stated', 'PATH_PROJECT_AFTER'],
  ['bin/lib/lesson-format.ts', 'skills/research-teach/PATH-FORMAT.md', 'readPath parses the numbered lines and their pipe-delimited fields, including comma-separated prerequisites; the pattern matches the after field check and its documented name', /key === 'after'|`after:`/],
  ['bin/commands/teach.ts', 'skills/research-teach/PATH-FORMAT.md', 'the PATH.md line grammar is parsed by next, which prints the fringe: and inner: lines (a built Project: line keeps the lines it names inner)'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', "the teach verbs, the serving line, .teach-serve.json, the line N of M nav and the index grouped by Project: line with each shape, the fringe: and inner: lines, teach attempt add with --answers, --result pass|fail and --answered, teach attempt import, teach path candidates with its no line and term groups, teach path edges, and teach export with its mention and source lines and --skip-ungated are quoted; next's readme: missing | ungated | ok line after fringe: complete is named in section 4, quoted in section 6; next's preferences: and preferences-unset: lines, and its review-due: line only with reminders, are named in section 4", '.teach-serve.json'],
  ['bin/lib/lesson.ts', 'bin/commands/related.ts', 'path candidates prints `related <id> --depth 2` as the query behind a linked candidate'],
  ['bin/commands/related.ts', 'test/related.test.mjs', 'the test pins the no-id message', 'related requires an entry id'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the prose line shape: paragraphs, sentences, avg words, longest', 'longest'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', 'the --prose flag of teach lint', 'prose'],
  ['skills/research-teach/SKILL.md', 'skills/research-teach/MISSION-FORMAT.md', 'the term check, the tool question and the environment question of the interview are restated in both; what the interview looks for on the machine before it proposes an environment (the lab tooling of the repo first when it has one) is in SKILL.md only', 'Task environment'],
  ['bin/commands/teach.ts', 'SECURITY.md', ".teach-serve.json and its { port, pid }, the listen(0, '127.0.0.1') binding and the serving line", '127.0.0.1'],
  ['bin/lib/teach-pages.ts', 'skills/research-teach/SKILL.md', "the lesson URL's /lessons/<id>.html path", '/lessons/'],
  ['bin/lib/teach-server.ts', 'skills/research-teach/SKILL.md', "the lesson URL's /lessons/<id>.html path", '/lessons/'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', "next's preferences: line, after review-failed:", 'preferences:'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', "next's preferences-unset: line, naming each preference with no bullet read", 'preferences-unset:'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', "next's preferences: line, which the skill reads for the learner's answers", 'preferences:'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', "next's preferences-unset: line, on which the skill writes the default bullets", 'preferences-unset:'],
  ['bin/lib/lesson.ts', 'docs/REFERENCE.md', 'the MISSION_PREF_INVALID code of teach lint', 'MISSION_PREF_INVALID'],
  ['bin/lib/lesson.ts', 'skills/research-teach/MISSION-FORMAT.md', 'the MISSION_PREF_INVALID code for a preference bullet that is not read', 'MISSION_PREF_INVALID'],
  ['bin/lib/teach.ts', 'skills/research-teach/MISSION-FORMAT.md', 'missionPrefs reads the Hints:, Path reviews: and Reminders: bullets under the Constraints heading in the forms the template and the Rules state, and the absent values always, no and none', 'Reminders:'],
  ['bin/lib/teach.ts', 'SECURITY.md', 'ATTEMPT_BODY_MAX, the exact Host 127.0.0.1:<port> check, and what GET / and /lessons.json read and return; what importAttempts checks and writes, RESULTS_MAX as 1 MiB; what exportWorkspace copies and leaves out, what sources.html carries and escapes, the wx flag, containment check and cleanup of writeExport, and what an exported page loads', 'ATTEMPT_BODY_MAX'],
  ['bin/lib/teach-server.ts', 'SECURITY.md', 'ATTEMPT_BODY_MAX, the exact Host 127.0.0.1:<port> check, and what GET / and /lessons.json read and return; what importAttempts checks and writes, RESULTS_MAX as 1 MiB; what exportWorkspace copies and leaves out, what sources.html carries and escapes, the wx flag, containment check and cleanup of writeExport, and what an exported page loads', 'ATTEMPT_BODY_MAX'],
  ['bin/commands/teach.ts', 'SECURITY.md', 'teach attempt import opens the given path once and reads at most the limit plus one byte', /RESULTS_MAX \+ 1|1 MiB and one byte/],
  ['bin/lib/serve-file.ts', 'SECURITY.md', 'the static path allowlist, folder and file containment, and the regular-file check for GLOSSARY.md', 'GLOSSARY.md'],
  ['bin/commands/teach.ts', 'SECURITY.md', 'the serve state refusal is quoted', 'cannot use as a regular workspace state file'],
  ['bin/commands/teach.ts', 'SECURITY.md', 'the serve startup warning for an invalid brand is quoted', 'brand: brand/brand.json is invalid; run teach lint'],
  ['bin/lib/teach-export.ts', 'SECURITY.md', 'the export path finding and refusal lines are quoted', /unservable |paths resolve outside their allowed locations or cannot be resolved; nothing written/],
  ['bin/commands/refresh.ts', 'SECURITY.md', 'RESEARCH_VAULT_ALLOW_NETWORK and --dry-run', 'RESEARCH_VAULT_ALLOW_NETWORK'],
  ['bin/commands/refresh.ts', 'skills/research-verify/SKILL.md', 'the --json result keys, storedBody among them', 'storedBody'],
  ['bin/commands/refresh.ts', 'docs/REFERENCE.md', 'the --json result keys, storedBody among them', 'storedBody'],
  ['bin/commands/export.ts', 'SECURITY.md', 'the export flag semantics'],
  ['bin/lib/exportjsonl.ts', 'docs/FINETUNING.md', 'the record shape, the meta fields and the chunk window rule', 'last_verified'],
  ['bin/commands/export.ts', 'docs/REFERENCE.md', 'the chunk, overlap, fresh-only and min-authority flags', 'min-authority'],
  ['bin/commands/export.ts', 'docs/FINETUNING.md', 'the chunk, overlap, fresh-only and min-authority flags', 'min-authority'],
  ['skills/research-teach/LESSON-FORMAT.md', 'test/fixtures/teach/lessons/0001-good.html', 'the single ```html example is byte-identical to the fixture'],
  ['bin/lib/lintrules.ts', 'scripts/check-encoding.ts', 'the mojibake regex and the BOM/CR checks are duplicated', '\\u00C3\\u00A2\\u00E2\\u201A\\u00AC'],
  ['bin/lib/lintrules.ts', 'docs/REFERENCE.md', 'lint codes are documented by name'],
  ['bin/lib/lintrules.ts', 'docs/ORCHESTRATOR-INTEGRATION.md', 'WARN_SYNTHESIS_* codes and the 1500-word limit', 'WARN_SYNTHESIS_'],
  ['bin/lib/lintrules.ts', 'bin/lib/agentsmd.ts', 'WARN_MISSING_SUMMARY and WARN_SOURCE_UNVERIFIED are named in the generated AGENTS.md', 'WARN_SOURCE_UNVERIFIED'],
  ['bin/lib/lintrules.ts', 'SECURITY.md', 'the warning code for a skipped entry link', 'WARN_ENTRY_LINK_SKIPPED'],
  ['bin/lib/lintrules.ts', 'test/vault-links.test.mjs', 'the warning code for a skipped entry link', 'WARN_ENTRY_LINK_SKIPPED'],
  ['bin/lib/lintrules.ts', 'test/entry-reads.test.mjs', 'the tests check the CRLF diagnostic with a small heap and after a failed read', 'file has CRLF line endings'],
  ['bin/lib/lintrules.ts', 'test/entry-reads.test.mjs', 'the small-heap test expects a field-shape finding', 'FIELD_SHAPE'],
  ['bin/lib/lintrules.ts', 'test/entry-reads.test.mjs', 'the failed-first-read test expects the synthesis note-coverage warning', 'WARN_SYNTHESIS_NO_NOTE_COVERAGE'],
  ['bin/commands/lint.ts', 'test/entry-reads.test.mjs', 'the frontmatter heap test checks the clean lint summary', 'lint: clean'],
  ['bin/commands/lint.ts', 'test/entry-reads.test.mjs', 'the failed-first-read test checks the lint JSON warnings field', 'warnings'],
  ['bin/lib/lintrules.ts', 'test/lintwarn.test.mjs', 'the synthesis tests check note coverage', 'WARN_SYNTHESIS_NO_NOTE_COVERAGE'],
  ['bin/lib/lintrules.ts', 'test/lintwarn.test.mjs', 'the synthesis tests check the monolithic warning', 'WARN_SYNTHESIS_MONOLITHIC'],
  ['bin/lib/fsutil.ts', 'test/lintwarn.test.mjs', 'the late-contributor test depends on visiting notes and sorting filenames there', 'notes'],
  ['bin/lib/capture-operation.ts', 'test/vault-links.test.mjs', 'the linked destination refusal message', 'destination is not a regular file'],
  ['bin/commands/search.ts', 'test/vault-links.test.mjs', 'the warning for an outside usage log', 'usage log was not written because it resolves outside the vault'],
  ['bin/lib/projectconfig.ts', 'test/vault-links.test.mjs', 'the existing binding refusal message', 'already exists at'],
  ['bin/lib/lintrules.ts', 'skills/research-authoring/SKILL.md', 'lint codes are named in prose', 'WARN_SOURCE_UNVERIFIED'],
  ['bin/lib/lintrules.ts', 'skills/research-capture/SKILL.md', 'lint codes are named in prose', 'WARN_MISSING_SUMMARY'],
  ['bin/lib/lintrules.ts', 'skills/research-review/SKILL.md', 'lint codes are named in prose', 'WARN_SOURCE_UNVERIFIED'],
  ['bin/lib/lintrules.ts', 'skills/research-orchestrate/SKILL.md', 'lint codes are named in prose', 'WARN_SYNTHESIS_MONOLITHIC'],
  ['bin/lib/advise.ts', 'skills/research-librarian/SKILL.md', "'thirteen sections', their list and OPEN_QUESTION_DAYS as 60 days", /\b60\b/],
  ['bin/lib/advise.ts', 'skills/research-librarian/SKILL.md', 'the field of a pair at one source_url with one version absent', 'source_url-unversioned'],
  ['bin/lib/advise.ts', 'docs/REFERENCE.md', 'OPEN_QUESTION_DAYS is written as 60 days in the advise row', /\b60\b/],
  ['bin/lib/advise.ts', 'bin/commands/search.ts', 'the queried event fields kind, ids, topic and outcome that the usage report counts', 'no-match'],
  ['skills/research-teach/LESSON-FORMAT.md', 'skills/research-teach/SKILL.md', "the mission block's sentence list (the win, the idea, the activity) is restated in step 5; the checked task's setup.sh, check.sh, solution.sh and requirements.json, the checker's ok <id> and FAIL <id>: <hint> lines, and the run.sh sequence (setup, ./check --dry-run --hints N, solution, check, setup, check, exit 0 on 1, 0, 1) are stated in section 3, and the file's rules, the output and the step form in Checked task", 'the idea'],
  ['skills/research-teach/LESSON-FORMAT.md', 'skills/research-teach/SKILL.md', "run.sh's check line, which the experiment's Result quotes and the step's ./check N line does not", './check --dry-run --hints'],
  ['skills/research-teach/LESSON-FORMAT.md', 'skills/research-teach/MISSION-FORMAT.md', "the Checked task paragraph scopes setup.sh and solution.sh to the environment MISSION.md's Task environment: bullet names", 'Task environment'],
  ['bin/lib/advise.ts', 'hooks/pre-web.ts', "the queried event's kind and ids that the usage report counts", "'queried'"],
  ['bin/lib/advise.ts', 'hooks/post-tool-use.ts', "the cited event's kind and id that the usage report counts", "'cited'"],
  ['bin/commands/capture.ts', 'skills/research-orchestrate/workflow', 'the --batch camelCase keys', 'contributingIds'],
  ['bin/lib/fetchsource.ts', 'test/fetchsource.test.mjs', 'the fetch deadline diagnostic is asserted', 'fetch deadline exceeded'],
  ['bin/lib/fetchsource.ts', 'test/fetchsource.test.mjs', 'the default fetch deadline is asserted in milliseconds', '60000'],
  ['bin/lib/fetchsource.ts', 'test/fetchsource.test.mjs', 'the malformed redirect diagnostic is asserted', 'malformed redirect Location'],
  ['bin/lib/fetchsource.ts', 'test/fetchsource.test.mjs', 'the required address check diagnostic is asserted', 'fetchSource: expected checkUrl'],
  ['bin/lib/fetchsource.ts', 'test/fetchsource.test.mjs', 'the Host header includes non-default ports and omits the default HTTPS port', 'Host'],
  ['bin/lib/ssrfguard.ts', 'test/fetchsource.test.mjs', 'the loopback redirect refusal diagnostic is asserted', 'refused non-public host:'],
  ['bin/lib/blocklist.ts', 'test/fetchsource.test.mjs', 'the fetch refusal code and message are asserted', 'SOURCE_BLOCKED'],
  ['bin/lib/blocklist.ts', 'test/blocklist.test.mjs', 'the invalid JSON diagnostic is asserted'],
  ['bin/lib/blocklist.ts', 'test/batch.test.mjs', 'the invalid JSON diagnostic is asserted for each URL in a batch', 'invalid meta/source-blocklist.json'],
  ['bin/lib/blocklist.ts', 'test/refresh.test.mjs', 'the invalid JSON diagnostic is asserted for refresh', 'invalid meta/source-blocklist.json'],
  ['bin/lib/fill.ts', 'test/fetchsource.test.mjs', 'the fill result for a refused address is asserted', 'refused'],
  ['bin/lib/quotes.ts', 'test/fetchsource.test.mjs', 'the quote-check failure reason for a refused address is asserted', 'blocked source: '],
  ['bin/commands/capture.ts', 'test/fetchsource.test.mjs', 'the blocked batch item diagnostic is asserted', '--force captures anyway'],
  ['bin/commands/capture.ts', 'test/batch.test.mjs', 'the non-text contentFile refusal is asserted', 'contentFile must be a path'],
  ['bin/commands/capture.ts', 'test/batch.test.mjs', 'the non-object plan item refusal is asserted', 'item must be a JSON object'],
  ['bin/commands/refresh.ts', 'test/fetchsource.test.mjs', 'the refresh result for a refused address is asserted', 'unreachable'],
  ['bin/lib/quotes.ts', 'skills/research-orchestrate/workflow', 'the Write prompt names the fields verify --quotes prints', 'foundIn'],
  ['bin/lib/quotes.ts', 'docs/REFERENCE.md', 'the verify row states the rule of a found quote: one line, or adjacent lines with no blank line between them', 'quote-matched'],
  ['bin/lib/quotes.ts', 'docs/RELIABILITY.md', 'research task recovery states the rule of a found quote: one line, or adjacent lines with no blank line between them', 'quote-matched'],
  ['bin/lib/packet.ts', 'bin/lib/quotes.ts', 'the note form of a quote-matched body row: quotes writes it, packet parses it; the run key pattern is shared', 'RUN_KEY'],
  ['bin/lib/packet.ts', 'SECURITY.md', 'the packet bullet states the size over which a source with quote rows is cut (PACKET_SMALL_BYTES, 8,000 bytes) and that every other entry is copied whole', '8,000'],
  ['bin/lib/packet.ts', 'skills/research-claims-gate/SKILL.md', 'step 1b states the packet rules: lines within three of a quote, refused for another run\'s rows, cannot pass a draft', 'cannot pass'],
  ['bin/commands/gate.ts', 'skills/research-claims-gate/SKILL.md', 'step 1b names --packet and --run and the packet: line', '--packet'],
  ['bin/lib/fill.ts', 'skills/research-orchestrate/workflow', 'the Write prompt lists the fill results and the flags it must not pass', 'version-floating'],
  ['bin/lib/fill.ts', 'skills/research-orchestrate/workflow', 'the script\'s FLOATING regular expression copies the nine words of FLOATING in fill.ts; test/skills.test.mjs compares the three lists', 'nightly'],
  ['bin/lib/fill.ts', 'skills/research-orchestrate/SKILL.md', 'unprotected sequential steps list the nine words of FLOATING in fill.ts; test/skills.test.mjs compares the three lists', 'nightly'],
  ['bin/commands/capture.ts', 'skills/research-capture/SKILL.md', 'the --batch camelCase keys', 'contributingIds'],
  ['bin/commands/capture.ts', 'SECURITY.md', 'the network gate of the URL-list ingest', 'RESEARCH_VAULT_ALLOW_NETWORK'],
  ['bin/commands/capture.ts', 'docs/REFERENCE.md', 'the three --batch inputs and --continue', 'continue'],
  ['bin/commands/capture.ts', 'skills/research-capture/SKILL.md', 'the three --batch inputs and --continue', 'continue'],
  ['bin/lib/blocklist.ts', 'docs/REFERENCE.md', 'the blocklist path, its row shape and the two scopes', 'source-blocklist.json'],
  ['bin/lib/blocklist.ts', 'skills/research-capture/SKILL.md', 'the blocklist path and its row shape', 'source-blocklist.json'],
  ['bin/lib/capture-entry.ts', 'bin/commands/capture.ts', 'a blocked batch item uses the existing capture refusal', '--force captures anyway'],
  ['SECURITY.md', 'docs/REFERENCE.md', 'the source address checks before a request are described in both documents', 'every redirect target before any request to that address'],
  ['hooks/pre-web.ts', 'docs/REFERENCE.md', 'the blocklist warning before a fetch', 'blocklist'],
  ['hooks/pre-web.ts', 'test/preweb.test.mjs', 'the line for a URL held by more than one active entry', 'captured as more than one entry'],
  ['hooks/pre-web.ts', 'docs/REFERENCE.md', 'the line for a URL held by more than one active entry', 'captured as more than one entry'],
  ['hooks/pre-web.ts', 'test/preweb.test.mjs', 'the line for a captured URL', 'with no conflicting content hashes as a duplicate.'],
  ['package.json', 'bin/lib/agentsmd.ts', 'the generated AGENTS.md reads the Node requirement from engines.node', 'engines'],
  ['bin/lib/host-install.ts', 'bin/lib/agentsmd.ts', 'the generated AGENTS.md names the Codex launcher installed for a project', '.research-vault-host/codex/run.mjs'],
  ['bin/lib/agentsmd.ts', 'test/agentsmd.test.mjs', 'the regression checks the generated CLI invocation', 'node <plugin folder>/bin/research-vault.mjs <subcommand>'],
  ['bin/lib/agentsmd.ts', 'docs/ORCHESTRATOR-INTEGRATION.md', 'AGENTS.md §2.6 is cited by number', '§2.6'],
  ['bin/lib/agentsmd.ts', 'docs/REFERENCE.md', 'AGENTS.md §5 and §5.2 are cited by number'],
  ['bin/lib/agentsmd.ts', 'skills/research-vault-usage/SKILL.md', 'AGENTS.md §2.7 and §5.2 are cited by number'],
  ['bin/lib/agentsmd.ts', 'skills/research-capture/SKILL.md', 'AGENTS.md §2.5 and §2.6 are cited by number', '§2.5'],
  ['bin/lib/agentsmd.ts', 'skills/research-orchestrate/SKILL.md', 'AGENTS.md §2.6 is cited by number', '§2.6'],
  ['bin/lib/agentsmd.ts', 'skills/research-orchestrate/workflow', 'the Write prompt cites AGENTS.md §2.6 by number', '§2.6'],
  ['bin/lib/agentsmd.ts', 'skills/research-review/SKILL.md', 'AGENTS.md §2.6 is cited by number', '§2.6'],
  ['bin/lib/agentsmd.ts', 'vault-template/meta/freshness-policy.md', 'freshness-policy §8 is cited by number', '§8'],
  ['vault-template/meta/freshness-policy.md', 'vault-template/meta/prompt-templates/probe-tool.md', 'freshness-policy §8 is cited by number', '§8'],
  ['.github/workflows/ci.yml', 'docs/ADOPTING.md', 'the adopter CI example repeats the CI Node line (26)', /node: \[26\]|node-version: 26/],
  ['.github/workflows/ci.yml', 'docs/REFERENCE.md', 'the CI matrix Node line (26), operating systems and steps are restated', /node: \[26\]|Node 26/],
  ['.gitattributes', 'scripts/check-encoding.ts', 'eol=lf keeps the CR gate green on Windows'],
  ['scripts/check-encoding.ts', 'test/git.test.mjs', 'the encoding regression asserts the CRLF diagnostic and encoding ok output'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', "the teach section states next's readme: line, its three values and when each is printed, and teach attempt import's exit 2 lines, cannot read and over 1 MiB, and teach export's exit 2 lines (no vault, inside the vault or a workspace directory, not an empty directory), its stderr refusal line, its cannot write line and its wrote line", 'readme: ungated'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', 'the results import refusal reason for a FIFO or a device', 'not a regular file'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', 'the cast check hit and non-cast refusal formats are quoted', 'not an asciicast v2 or v3 file'],
  ['bin/commands/teach.ts', 'skills/research-teach/README-FORMAT.md', "the Gated like a lesson rule states next's readme: line and its three values", 'readme: ungated'],
  ['bin/lib/teach.ts', 'bin/lib/lesson.ts', 'teach lint uses the code and message returned by validateEntry', 'validateEntry('],
  ['bin/lib/teach.ts', 'test/teach-store.test.mjs', 'the store tests pin the validation codes and messages', 'MISSING_REQUIRED'],
  ['bin/lib/teach.ts', 'test/teach-serve.test.mjs', 'the HTTP tests pin the attempt refusals and their messages', 'answers must be one in-range integer per quiz item'],
  ['bin/lib/capture-operation.ts', 'test/capture-operation.test.mjs', 'the capture tests pin the preparation fault codes and messages', 'ambiguous source URL/version'],
  ['bin/lib/labs.ts', 'bin/lib/lesson.ts', 'teach lint reads individual problems from a coded readLabs error', 'LAB_MANIFEST_INVALID'],
  ['bin/lib/labs.ts', 'test/teach-labs.test.mjs', 'the manifest test pins the readLabs error code and problems', 'LAB_MANIFEST_INVALID'],
  ['bin/lib/lesson.ts', 'test/teach-labs.test.mjs', 'the lint test pins the finding code for each invalid manifest problem', 'LAB_MANIFEST_INVALID'],
  ['bin/lib/labs.ts', 'skills/research-teach/LESSON-FORMAT.md', "the Labs section states readLabs's manifest keys, limits (cost 200, timeout 7200, checks 10), LAB_TEXT_BAD_RE as words, the three roots, the id, env and path patterns, and labPin's key order", '^[A-Za-z0-9._/-]+$'],
  ['bin/lib/lesson.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the Labs section names the eight LAB_* codes and quotes their messages', 'read the change, then copy sha256'],
  ['bin/lib/serve-file.ts', 'skills/research-teach/LESSON-FORMAT.md', "the Labs section quotes labStepsHtml's served elements and LAB_OPEN_LINE", 'To run this lab from the page, open the lab address teach serve printed when it started.'],
  ['bin/lib/serve-file.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the copy instructions name the working folder', 'the folder that holds index.html'],
  ['bin/lib/serve-file.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the copy instructions name the recovery command', 'chmod +x'],
  ['bin/lib/serve-file.ts', 'skills/research-teach/LESSON-FORMAT.md', 'the copy check instructions share a heading', 'Before you start'],
  ['bin/lib/serve-file.ts', 'test/teach-export.test.mjs', 'the copy tests check the working folder instructions', 'the folder that holds index'],
  ['bin/lib/serve-file.ts', 'test/teach-export.test.mjs', 'the copy tests check the executable-bit instructions', /chmod \\?\+x/],
  ['bin/lib/serve-file.ts', 'test/teach-export.test.mjs', 'the task copy test checks the automatic check guidance', 'This copy has no automatic check.'],
  ['bin/lib/serve-file.ts', 'test/teach-export.test.mjs', 'the copy tests check the heading and command labels in order', /(?=[\s\S]*Before you start)(?=[\s\S]*Open a shell)(?=[\s\S]*Check your work)/],
  ['bin/lib/teach-pages.ts', 'skills/research-teach/README-FORMAT.md', "readmeDraft's manifest row (labs/labs.json: <id>, <cost>; env: <names or none>, an escaped |) is stated", 'labs/labs.json: '],
  ['bin/lib/labs.ts', 'SECURITY.md', 'the Lab runs section states LAB_BODY_MAX, the cookie name, LAB_ID_RE, the scripts each action hashes and every labRefusal body', 'rv-labs-'],
  ['bin/lib/labs.ts', 'docs/REFERENCE.md', "the teach section quotes labRefusal's busy and not running bodies, the runner's final lines, the redaction marker and the limits (2 s, 5 s, 10 s, 1 MiB)", 'lab: verify pass'],
  ['bin/lib/labs.ts', 'SECURITY.md', 'the Lab runs section states STOP_GRACE, KILL_WAIT, CHECK_TIMEOUT, LAB_OUTPUT_MAX, LAB_QUIET, the 65536-character line rule, LAB_ENV_ALLOW by name, the spawn options, the 503 while stopping and every final line', 'LAB_ENV_ALLOW'],
  ['bin/lib/labs.ts', 'SECURITY.md', "the What runs bullet states launch()'s refusal of a script whose first two bytes are not #!", 'could not start: ENOEXEC'],
  ['bin/lib/labs.ts', 'docs/REFERENCE.md', 'the startup scan warning uses LAB_ENV_VALUE_MIN, 8 characters', '8'],
  ['bin/lib/labs.ts', 'SECURITY.md', 'the startup scan warning uses LAB_ENV_VALUE_MIN, 8 characters', 'check 11 refuses it for a run'],
  ['bin/lib/lesson.ts', 'bin/lib/labs.ts', 'launch() and lint both use the shebang result from checkPinnedScript', 'script.hasShebang'],
  ['skills/research-teach/assets/quiz.js', 'bin/lib/serve-file.ts', "renderLab acts on data-lab-live and data-lab-verify, which withLessonSteps adds under --labs on a request with the cookie, and posts {\"lab\": \"<id>\"} to the /lab/<action> routes", 'data-lab-live'],
  ['skills/research-teach/assets/quiz.js', 'bin/lib/labs.ts', "labStatus takes the status from a final line starting 'lab: ', which only the runner writes: lineRedactor puts '> ' before a script piece starting lab:", "startsWith('lab:"],
  ['bin/lib/labs.ts', 'skills/research-teach/assets/quiz.js', 'the runner writes the sign-of-life line that labOutput recognises', 'lab: still running, '],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/LESSON-FORMAT.md', "the Labs section names renderLab's buttons, its output pre and its status line", 'Check my work'],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/assets/lesson.css', 'renderCopy gives its button and the box around a step command the classes the stylesheet places, and hides in print', 'command-copy'],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/assets/lesson.css', 'renderLab gives the line that names the action the class the stylesheet styles', 'lab-action'],
  ['skills/research-teach/terminal/terminal.mjs', 'skills/research-teach/assets/lesson.css', "the stylesheet hides the page's own Copy button while the terminal page's Run or Copy button is on the same command, and hides that button in print", 'term-run'],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/terminal/terminal.mjs', "the page's Copy and the terminal page's Copy take the same step commands and fall back the same way on a refused clipboard", 'Copy refused'],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/LESSON-FORMAT.md', 'the marker that gives a task command its Copy button', 'data-command'],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/LESSON-FORMAT.md', 'the sessionStorage key of an unfinished quiz is stated', 'research-vault-quiz:'],
  ['skills/research-teach/assets/quiz.js', 'skills/research-teach/LESSON-FORMAT.md', "the navigation bar's latest attempt line is quoted", 'Latest attempt: '],
  ['skills/research-teach/assets/quiz.js', 'bin/lib/teach-server.ts', "renderNav reads the lesson's latest attempt, and a task lesson's second row, from the route createServer answers", '/progress.json'],
  ['skills/research-teach/assets/quiz.js', 'bin/lib/teach-pages.ts', "the latest attempt wording: renderNav on a lesson page and fmtScore on the served index both say the summary, else the result, else <score>/<total>, then on <date>", / on \$\{/],
  ['bin/lib/teach-pages.ts', 'skills/research-teach/assets/lesson.css', "indexHtml gives a lesson's latest attempt the class the stylesheet styles", 'lesson-latest'],
  ['bin/lib/teach-pages.ts', 'skills/research-teach/LESSON-FORMAT.md', "the served index's latest attempt text is quoted", 'latest: '],
  ['bin/lib/teach-pages.ts', 'skills/research-teach/README-FORMAT.md', 'markdownHtml renders the numbered steps the template asks for under How to take it as an ordered list'],
  ['skills/research-teach/LESSON-FORMAT.md', 'skills/research-teach/assets/lesson.css', 'the format allows h3 headings inside model, fact and debrief, and the stylesheet styles them', 'h3'],
  ['skills/research-teach/terminal/terminal.mjs', 'test/terminal.test.mjs', 'the page test pins the line for a lesson server that has stopped', 'The lesson server has stopped.'],
  ['bin/commands/teach.ts', 'SECURITY.md', "serve's start warning line and its SIGINT, SIGTERM and SIGHUP handlers under --labs are stated", 'holds the value of'],
  ['bin/lib/teach-export.ts', 'SECURITY.md', "exportWorkspace's lab-manifest refusal is quoted", 'lab-manifest labs/labs.json: invalid; run teach lint'],
  ['bin/lib/teach-export.ts', 'docs/REFERENCE.md', "exportWorkspace's lab-manifest refusal is quoted", 'lab-manifest labs/labs.json: invalid; run teach lint'],
  ['bin/lib/teach-export.ts', 'SECURITY.md', 'the lab pin refusal format is quoted', /lab-pin (?:\$\{nameOf\(pagePath\)\}|<page>)/],
  ['bin/lib/teach-export.ts', 'SECURITY.md', 'the lab script refusal format is quoted', /lab-script (?:\$\{nameOf\(path\)\}|<path>)/],
  ['bin/lib/teach-export.ts', 'docs/REFERENCE.md', 'the lab pin refusal format is quoted', /lab-pin (?:\$\{nameOf\(pagePath\)\}|<page>)/],
  ['bin/lib/teach-export.ts', 'docs/REFERENCE.md', 'the lab script refusal format is quoted', /lab-script (?:\$\{nameOf\(path\)\}|<path>)/],
  ['bin/lib/teach-export.ts', 'test/teach-export.test.mjs', 'the lab pin refusals quote their reasons', /(?=[\s\S]*lab is not in the manifest)(?=[\s\S]*lesson does not store the lab's current pin)/],
  ['bin/lib/teach-export.ts', 'test/teach-export.test.mjs', 'the lab script refusals quote their reasons', /(?=[\s\S]*script path is invalid or unreadable)(?=[\s\S]*script does not match its pin)/],
  ['bin/lib/teach-export.ts', 'test/teach-export.test.mjs', 'the copy tests check the owner executable bit set by the writer mode for named scripts', /EXECUTABLE_MODE|S_IXUSR/],
  ['bin/lib/teach-export.ts', 'SECURITY.md', 'the lab copy documents the writer mode for owner-executable scripts', /0o?755/],
  ['bin/lib/teach-export.ts', 'docs/REFERENCE.md', 'the lab copy preserves the source owner executable bit', /ownerExecutable|owner executable bit/],
  ['bin/lib/teach-export.ts', 'docs/REFERENCE.md', 'the export includes the task setup script at its original evidence path', 'setup.sh'],
  ['bin/lib/teach-export.ts', 'SECURITY.md', 'the export includes the task setup script and checks it with the lab scripts', 'setup.sh'],
  ['bin/lib/teach-export.ts', 'SECURITY.md', 'the secret refusal names the path and kind or environment name', /secret (?:\$\{nameOf\(path\)\}: \$\{safe\(kind\)\}|<path>: <NAME>)/],
  ['bin/lib/teach-export.ts', 'docs/REFERENCE.md', 'the secret refusal names the path and kind or environment name', /secret (?:\$\{nameOf\(path\)\}: \$\{safe\(kind\)\}|<path>: <NAME>)/],
  ['bin/lib/teach-export.ts', 'test/teach-containment.test.mjs', 'the export tests check the path refusal', 'teach export: paths resolve outside their allowed locations or cannot be resolved; nothing written'],
  ['bin/lib/teach-export.ts', 'test/teach-export.test.mjs', 'the glossary export test checks the unservable line and path refusal', 'teach export: paths resolve outside their allowed locations or cannot be resolved; nothing written'],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the workspace paths in the path heads are checked', /\| (?:built|pool) /],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the missing vault refusal is checked', 'no vault at '],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the lint warning format is checked', /warning (?:\$\{warning\.code\}|WARN_LESSON_TIME_WORD) /],
  ['bin/lib/lesson.ts', 'test/teach.test.mjs', 'the warning test quotes the advice for relative time words', 'take a version or date from the cited entry instead'],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the attempt import and answered-attempt refusals are checked', /teach attempt (?:import: cannot read|add:) /],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the oversized results-file refusal is checked', ' is over 1 MiB'],
  ['bin/commands/teach.ts', 'test/teach-serve.test.mjs', 'the CLI import tests check the size and read refusals', /is over 1 MiB|teach attempt import: cannot read |not a regular file/],
  ['bin/commands/teach.ts', 'test/teach-serve.test.mjs', 'the oversized results test pins one open, the bytes read and one close', /openSync[\s\S]*readSync[\s\S]*closeSync/],
  ['bin/commands/teach.ts', 'test/teach-serve.test.mjs', 'a results directory is refused with EISDIR', 'EISDIR'],
  ['bin/lib/teach.ts', 'test/teach-serve.test.mjs', 'the CLI import tests pin the byte limit', /1_048_57[67]|RESULTS_MAX(?:: number)? = MIB/],
  ['bin/lib/teach.ts', 'test/teach-serve.test.mjs', 'the CLI import test checks the recorded line at the byte limit', 'recorded '],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the clock test checks the review-due line at the time next started', 'review-due: '],
  ['bin/lib/task.ts', 'test/teach.test.mjs', 'the clock test checks the persisted run state and the open line', 'certification: open '],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the candidate test checks the line for a term no path line covers', 'no path line covers it'],
  ['bin/lib/lesson.ts', 'test/teach.test.mjs', 'the candidate test checks the query for a term found in the entry body', '--body'],
  ['bin/lib/task-requirements.ts', 'test/teach.test.mjs', 'the requirements key refusal is checked after screening', 'requirements.json has the key '],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the ordinary check refusal format is checked', /teach check: (?:\$\{lessonNumber\}|0001): /],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the cast hit and non-cast refusal formats are checked', 'not an asciicast v2 or v3 file'],
  ['bin/commands/teach.ts', 'test/teach-export.test.mjs', 'the output-directory diagnostics and write summary are checked', 'exists and is not an empty directory'],
  ['bin/commands/teach.ts', 'test/teach-serve.test.mjs', 'the first serving line names the workspace and loopback address', ' at http://127.0.0.1:'],
  ['bin/commands/teach.ts', 'test/teach-labs.test.mjs', 'the startup warning that names a secret-bearing file is checked', 'holds the value of'],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the next test checks the fringe line', 'fringe: '],
  ['bin/commands/teach.ts', 'test/teach.test.mjs', 'the next test checks the numbered criterion', /(?:\$\{i \+ 1\}|1)\. \$\{(?:screenText\(criterion, WORKSPACE_TEXT_MAX\)|criterion)\}/],
  ['bin/lib/teach-pages.ts', 'test/teach.test.mjs', 'the README draft lab row is checked', 'labs/labs.json: '],
  ['bin/lib/teach-pages.ts', 'test/teach.test.mjs', 'the README draft Project row is checked', /\| (?:\$\{project === null|Project: \$\{title\})/],
  ['bin/lib/teach-export.ts', 'test/teach-export.test.mjs', 'the export findings and cited source lines are checked', /case-collision |not gated |unknown-source |secret |source /],
  ['bin/lib/teach-export.ts', 'test/teach-export.test.mjs', 'the export mention line is checked', 'mention '],
  ['bin/lib/labs.ts', 'test/teach-containment.test.mjs', 'the lab refusal test checks the response for a missing pin', "no lesson stores this lab's current pin"],
  ['bin/lib/teach-server.ts', 'SECURITY.md', "createServer's lab address flow (303, the Set-Cookie attributes, next, reusable for the life of the server), the two framing headers under --labs and the lab POST checks 1 to 5 are stated", 'HttpOnly; SameSite=Strict; Path=/'],
  ['bin/commands/teach.ts', 'SECURITY.md', 'the labs: open line and the exit 2 on an invalid labs.json are quoted', '/labs/open?t='],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', 'the 64 hex characters in the lab address come from LAB_OPEN_TOKEN_BYTES', '/labs/open?t='],
  ['bin/commands/teach.ts', 'SECURITY.md', 'the 64 hex characters in the lab address come from LAB_OPEN_TOKEN_BYTES, 32 random bytes', 'randomBytes('],
  ['bin/commands/teach.ts', 'bin/lib/teach-server.ts', 'createServer checks the 64-character hex token made from LAB_OPEN_TOKEN_BYTES', 'openToken'],
  ['bin/lib/brand.ts', 'skills/research-teach/assets/lesson.css', "BRAND_TOKENS is read from lesson.css's first :root block, and brandCss copies its two dark selectors", ':root:not([data-theme="light"])'],
  ['bin/lib/brand.ts', 'skills/research-teach/BRAND-FORMAT.md', "the format states readBrand's keys (dividers among them), its path, colour, family and audience rules and the eight-alias limit, and withBrand's link, style, header and footer", 'brand-footer'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', "serve's start line for an invalid brand.json is quoted", 'brand: brand/brand.json is invalid; run teach lint'],
  ['bin/commands/teach.ts', 'test/teach-containment.test.mjs', 'the server test checks the invalid brand startup line', 'brand: brand/brand.json is invalid; run teach lint'],
  ['bin/commands/teach.ts', 'test/teach-containment.test.mjs', 'the mission link test checks the CLI usage line', 'usage: research-vault teach assets upgrade <workspace> | record add|supersede ...'],
  ['bin/commands/teach.ts', 'test/teach-containment.test.mjs', 'the next test checks the README status after a complete path', 'readme: ungated'],
  ['bin/commands/teach.ts', 'test/teach-write-containment.test.mjs', 'the serve tests check the state file refusal', 'cannot use as a regular workspace state file'],
  ['bin/commands/teach.ts', 'test/teach-write-containment.test.mjs', 'the serve tests read the workspace and the port from the serving line', 'serving '],
  ['bin/lib/containment.ts', 'SECURITY.md', 'the threat model states the limits of comparing resolved path names'],
  ['bin/lib/containment.ts', 'test/teach-write-containment.test.mjs', 'the teach write tests check the workspace folder refusal', 'path is outside its workspace folder or cannot be resolved'],
  ['bin/commands/teach.ts', 'test/teach-write-containment.test.mjs', 'the check test uses the dry-run flag to verify it does not require the attempts folder', "'dry-run'"],
  ['bin/lib/task.ts', 'test/teach-write-containment.test.mjs', 'the certification tests check the state file refusal', 'Remove it by hand.'],
  ['bin/lib/teach.ts', 'test/teach-write-containment.test.mjs', 'the attempt import test checks the recorded line', 'recorded '],
  ['bin/lib/teach-server.ts', 'test/teach-write-containment.test.mjs', 'the serve test checks the attempt refusal when the workspace location changes', 'workspace location changed or cannot be resolved'],
  ['bin/research-vault.ts', 'test/teach-write-containment.test.mjs', 'the attempt CLI tests check the dispatcher error prefix', 'error: '],
  ['bin/lib/teach-export.ts', 'docs/REFERENCE.md', "exportWorkspace's brand refusal is quoted", 'brand brand/brand.json: invalid; run teach lint'],
  ['bin/lib/lesson.ts', 'skills/research-teach/BRAND-FORMAT.md', "the Lint section names lintWorkspace's BRAND_ codes (dividers.image under BRAND_FILE_MISSING, dividers under BRAND_ALT_MISSING), the contrast pairs and threshold, the style-colour forms and BRAND_VOICE's prose", 'BRAND_OFF_PALETTE'],
  ['bin/lib/teach-pages.ts', 'skills/research-teach/BRAND-FORMAT.md', "the Dividers section states the divider address createServer serves and exportWorkspace writes, the reading order withDividers builds and the page dividerHtml writes", '/dividers/'],
  ['bin/lib/teach-pages.ts', 'docs/REFERENCE.md', 'the teach section states the divider address createServer serves and exportWorkspace writes', '/dividers/'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', 'the terminal: open line serve prints under --terminal without --labs is quoted', 'terminal: open http://127.0.0.1:'],
  ['bin/commands/teach.ts', 'SECURITY.md', 'the terminal: open line serve prints under --terminal without --labs is quoted', 'terminal: open http://127.0.0.1:'],
  ['bin/commands/teach.ts', 'skills/research-teach/SKILL.md', 'section 5 quotes the terminal: open line serve prints under --terminal without --labs', 'terminal: open http://127.0.0.1:'],
  ['bin/lib/teach-server.ts', 'skills/research-teach/SKILL.md', "section 5 opens the address with next=/term/lessons/<id>.html, which createServer's /labs/open accepts under --terminal", '/term/lessons/'],
  ['bin/commands/teach.ts', 'docs/REFERENCE.md', "serve's refusal of --terminal without python3 and its pty module is quoted", 'teach serve: --terminal needs python3 with its pty module'],
  ['bin/commands/teach.ts', 'SECURITY.md', "serve's refusal of --terminal without python3 and its pty module is quoted", 'teach serve: --terminal needs python3 with its pty module'],
  ['bin/lib/teach-server.ts', 'docs/REFERENCE.md', "the teach serve section states createServer's /term/ routes, their bodies and refusals, next=/term/lessons/ and the --terminal framing headers", '/term/stream'],
  ['bin/lib/teach-server.ts', 'SECURITY.md', "the Terminal section states createServer's /term/ routes, their checks, bodies and refusals, next=/term/lessons/ and the --terminal framing headers", 'no terminal cookie; open the address teach serve printed'],
  ['bin/lib/teach-server.ts', 'docs/REFERENCE.md', 'the terminal POST body limit repeats TERM_BODY_MAX', '65536'],
  ['bin/lib/teach-server.ts', 'SECURITY.md', 'the terminal POST body limit repeats TERM_BODY_MAX', '65536'],
  ['bin/lib/teach-server.ts', 'docs/REFERENCE.md', 'the terminal resize ranges come from TERMINAL_ROWS_MAX and TERMINAL_COLS_MAX', '1000'],
  ['bin/lib/teach-server.ts', 'SECURITY.md', 'the terminal resize ranges come from TERMINAL_ROWS_MAX and TERMINAL_COLS_MAX', '1000'],
  ['bin/lib/teach-server.ts', 'docs/REFERENCE.md', 'the teach serve section quotes the full input queue status and refusal body', /(?:HTTP\.serviceUnavailable|503)(?:, '| `)terminal input not accepted: the shell is not reading/],
  ['bin/lib/teach-server.ts', 'SECURITY.md', 'the Terminal section quotes the full input queue status and refusal body', /(?:HTTP\.serviceUnavailable|503)(?:, '| `)terminal input not accepted: the shell is not reading/],
  ['bin/lib/teach-server.ts', 'SECURITY.md', "the Terminal section states createServer's GET /term/lessons/<lesson id>.html (termPage) and GET /terminal/<file> (TERMINAL_FILES by name)", '/terminal/'],
  ['bin/lib/terminal.ts', 'SECURITY.md', "the Terminal section states the helper's pty, the shell's environment, KEPT_MAX, UNSENT_MAX and the SIGHUP and SIGKILL to the helper's group", 'xterm-256color'],
  ['bin/lib/terminal.ts', 'SECURITY.md', 'the Terminal section states PENDING_INPUT_MAX and INPUT_QUEUE_MAX as 1 MiB each', /INPUT_QUEUE_MAX = 1024 \* 1024[\s\S]*PENDING_INPUT_MAX(?:: number)? = MIB|Node input buffer is at 1 MiB or more \(the Python helper stops reading its standard input while it holds 1 MiB\)/],
  ['bin/lib/terminal.ts', 'SECURITY.md', 'the Python preflight command is quoted', '-I -c "import pty"'],
  ['bin/lib/terminal.ts', 'test/teach-labs.test.mjs', 'the serve source scan checks Python argument and spawn option tokens', 'import pty'],
  ['bin/lib/terminal.ts', 'test/terminal.test.mjs', 'the terminal tests pin both isolated starts at the file-system root, the workspace and launcher arguments, and the shell environment for both launcher variables', /PYTHONEXECUTABLE|__PYVENV_LAUNCHER__/],
  ['bin/lib/terminal.ts', 'test/terminal.test.mjs', 'the terminal tests use the full-queue result and pin the 1 MiB input limits', "'full'"],
  ['bin/lib/terminal.ts', 'bin/lib/teach-server.ts', 'the input route checks the full-queue result', "'full'"],
  ['bin/lib/teach-server.ts', 'test/terminal.test.mjs', 'the terminal tests pin the full input queue status and refusal body', /(?:HTTP\.serviceUnavailable|503)(?:, '| `)terminal input not accepted: the shell is not reading/],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'the page reads the shell\'s output on the route createServer answers', '/term/stream'],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'the page posts what is typed to the route createServer answers', '/term/input'],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'the page shows the input warning on 503', /send\(req, res, HTTP\.serviceUnavailable, 'terminal input not accepted|r\.status === 503/],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'the page retries input on the status for a full input queue', /send\(req, res, HTTP\.serviceUnavailable, 'terminal input not accepted|r\.status === 503\) \{[^}]*return 'retry'/],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'the page hides the input warning on 200', /accepted \? send\(req, res, HTTP\.ok,|r\.status === 200/],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'the page posts its size to the route createServer answers', '/term/resize'],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'all three terminal routes take the lesson in the query', /getAll\('lesson'\)|\?lesson=/],
  ['bin/lib/teach-server.ts', 'SECURITY.md', 'the terminal routes read the lesson query', /getAll\('lesson'\)|\?lesson=/],
  ['bin/lib/teach-server.ts', 'docs/REFERENCE.md', 'the terminal routes read the lesson query', /getAll\('lesson'\)|\?lesson=/],
  ['bin/lib/teach-server.ts', 'test/terminal.test.mjs', 'the terminal tests send the lesson query', /getAll\('lesson'\)|\?lesson=/],
  ['bin/lib/teach-server.ts', 'test/baseline-docker.test.mjs', 'the baseline terminal test sends the lesson query', /getAll\('lesson'\)|\?lesson=/],
  ['bin/lib/teach-server.ts', 'test/teach-serve.test.mjs', 'the terminal-disabled route probes send the lesson query', /getAll\('lesson'\)|\?lesson=/],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'the stream names its target in a header that page input echoes', 'x-terminal-target'],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'the terminal target names are own and lab followed by a colon and an encoded id', /'own'[^\n]*lab:|startsWith\('lab:'\)/],
  ['bin/lib/teach-server.ts', 'SECURITY.md', 'the stream header names the terminal target and can guard page input', 'x-terminal-target'],
  ['bin/lib/teach-server.ts', 'test/terminal.test.mjs', 'the terminal tests pin the target header', 'x-terminal-target'],
  ['bin/lib/teach-server.ts', 'test/terminal.test.mjs', 'the terminal tests pin the own and lab header values', /'own'[^\n]*lab:/],
  ['bin/lib/teach-server.ts', 'SECURITY.md', 'a stale page input target gets a refusal line', 'terminal target changed'],
  ['bin/lib/teach-server.ts', 'test/terminal.test.mjs', 'the test pins the refusal when the page input target changed', 'terminal target changed'],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'the page gets the lesson id pattern from the frame data attribute', /data-lesson-pattern|dataset\.lessonPattern/],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'the page keeps the original folder name from the pane line element', 'term-folder'],
  ['bin/lib/labs.ts', 'SECURITY.md', 'the lab shell environment comes from the lab allow list and declared names', 'labEnv'],
  ['bin/lib/labs.ts', 'test/teach-labs.test.mjs', 'the source scan pins the shared script start check', 'scriptStartRefusal'],
  ['bin/lib/labs.ts', 'test/teach-labs.test.mjs', 'the source scan checks that the pinned path passes its pin to the shared script reader', 'readLabScript'],
  ['bin/lib/labs.ts', 'test/terminal.test.mjs', 'the terminal test pins the shell script pin refusal', 'pin mismatch:'],
  ['bin/lib/labs.ts', 'test/terminal.test.mjs', 'the terminal test pins the missing shebang refusal', 'could not start: ENOEXEC'],
  ['bin/lib/labs.ts', 'test/terminal.test.mjs', 'the terminal test pins the stale lesson pin refusal', "no lesson stores this lab's current pin"],
  ['bin/lib/labs.ts', 'test/terminal.test.mjs', 'the terminal test pins the unset lab environment refusal', 'or multi-line'],
  ['bin/lib/labs.ts', 'test/terminal.test.mjs', 'the terminal test pins the invalid manifest refusal', 'labs/labs.json is invalid; run teach lint'],
  ['bin/lib/terminal.ts', 'SECURITY.md', 'a shell start refusal ends in CR LF', /\$\{start\}\\r\\n|A start refusal sends its line followed by CR LF/],
  ['bin/lib/terminal.ts', 'test/terminal.test.mjs', 'the terminal test checks that a shell refusal ends in CR LF', /\$\{(?:start|message)\}\\r\\n/],
  ['skills/research-teach/terminal/terminal.mjs', 'SECURITY.md', 'the page posts empty input and treats 200 or 503 as confirmation that the shell is running', /post\('\/term\/input', lesson, \{ data: '' \}[^\n]*\n[^\n]*reply\.status !== 200 && reply\.status !== 503|\{"data":""\}[^\n]*only 200 or 503 as confirmation/],
  ['skills/research-teach/terminal/terminal.mjs', 'test/terminal.test.mjs', 'the lab pane line identifies where commands run and how long they can keep running', 'A command you start there keeps running until the lab stops.'],
  ['skills/research-teach/terminal/terminal.mjs', 'test/terminal.test.mjs', 'the own shell pane line identifies the learner’s machine and folder', 'This terminal types into a shell on your own machine, in the folder'],
  ['skills/research-teach/terminal/terminal.mjs', 'test/terminal.test.mjs', 'the page test pins the Copy and Run button kinds', /'Copy'|\bCopy\b/],
  ['skills/research-teach/terminal/terminal.mjs', 'skills/research-teach/LESSON-FORMAT.md', 'lesson step buttons are Run in the lab and Copy in the own shell'],
  ['skills/research-teach/terminal/terminal.mjs', 'skills/research-teach/SKILL.md', 'lesson step buttons are Run in the lab and Copy in the own shell'],
  ['skills/research-teach/terminal/terminal.mjs', 'docs/REFERENCE.md', 'lesson step buttons are Run in the lab and Copy in the own shell', /kind === 'own'\) return 'Copy';\s*if \(target\?\.kind === 'lab'\) return 'Run'|Run for a lab shell and Copy for the own shell/],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'INPUT_MAX, the body size the input queue splits at, is TERM_BODY_MAX', '65536'],
  ['bin/lib/teach-server.ts', 'skills/research-teach/terminal/terminal.mjs', 'the script opens the terminal in the .term-screen element and finds the frame of the page termPage builds', 'term-screen'],
  ['skills/research-teach/terminal/terminal.mjs', 'test/terminal.test.mjs', 'showEnded clears pending input as the queue tests exercise', /const showEnded = \(\) => \{\s*typeIn\.clear\(\);|\n  typeIn\.clear\(\);\n  typeIn\('new'\);/],
  ['skills/research-teach/terminal/terminal.mjs', 'test/terminal.test.mjs', 'the new-shell button clears pending input before opening a stream', /again\.addEventListener\('click', \(\) => \{\s*typeIn\.clear\(\);\s*open\(\);|\n  typeIn\.clear\(\);\n  typeIn\('new'\);/],
  ['bin/lib/terminal.ts', 'docs/REFERENCE.md', "the teach serve section states the shell's environment, KEPT_MAX, UNSENT_MAX and the SIGHUP and SIGKILL to the helper's group", 'xterm-256color'],
  ['bin/lib/terminal.ts', 'docs/REFERENCE.md', 'the teach serve section states PENDING_INPUT_MAX and INPUT_QUEUE_MAX as 1 MiB each', /INPUT_QUEUE_MAX = 1024 \* 1024[\s\S]*PENDING_INPUT_MAX(?:: number)? = MIB|Node input buffer is at 1 MiB or more \(the Python helper stops reading its standard input while it holds 1 MiB\)/],
  ['skills/research-teach/terminal/terminal.mjs', 'skills/research-teach/terminal/terminal.css', 'the terminal input warning paragraph uses the same spacing as the ended paragraph', 'term-not-reading'],
  ['bin/lib/node-floor.mjs', 'test/smoke.test.mjs', 'the old-Node refusal line', 'or newer is required'],
  ['bin/lib/node-floor.mjs', 'test/launcher.test.mjs', 'the npm-install refusal line and the launcher tests for the compile cache', 'research-vault: install as a plugin or git clone, not through npm (node_modules).'],
  ['test/helpers.mjs', 'test/launcher.test.mjs', 'the launcher tests exercise the default compile-cache opt-out and its removal', 'NODE_DISABLE_COMPILE_CACHE'],
  ['tooling/package.json', 'test/launcher.test.mjs', 'the floor guard uses the pinned parser', 'acorn'],
  ['scripts/deps.ts', 'test/launcher.test.mjs', 'the launcher guard uses import and tests edges and their from and to paths', "'tests'"],
  ['scripts/deps.ts', 'test/layering.test.mjs', 'the layering tests use the import edge kind and its from and to paths', /(?:'tests' :|kind ===) 'import'/],
];

const esc = (literal: string) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const extensionOf = (filePath: string): string => /\.d\.m?ts$/.exec(filePath)?.[0] ?? posix.extname(filePath);
export const isCodeFile = (filePath: string): boolean => CODE_EXT.includes(extensionOf(filePath));
const read = (repoFile: string) => readFileSync(join(PLUGIN_ROOT, repoFile), 'utf8');
const lsFiles = (...flags: string[]) => runGit(['ls-files', '-z', '--exclude-standard', ...flags], { processCwd: PLUGIN_ROOT, timeout: 0, stderr: 'inherit' }).split('\0').filter(Boolean);
const fmName = (text: string) => text.match(/^---\n[\s\S]*?^name:\s*(\S+)/m)?.[1];
function required<Value>(value: Value | undefined, message: string): Value {
  if (value === undefined) throw new Error(message);
  return value;
}
// The `from` alternative covers type-only imports and re-exports, including across lines.
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const imports = (file: string, text: string) => [...text.matchAll(IMPORT_RE)].map(([, path]: RegExpMatchArray) =>
  posix.normalize(posix.join(posix.dirname(file), required(path, 'imports: expected an import path'))));

// The flags a command accepts: args.<flag>, args['<flag>'] and
// the reader `textFlag` called with args and a literal flag name, in its module and in the bin/lib
// modules it imports directly.
// ponytail: a flag read by a shared lib module is accepted for every command importing it, and a
// boolean flag missing from BOOL in bin/lib/args.ts is not detected.
const FLAG_READ_RE = /\bargs(?:\.([\w$]+)|\['([^']+)'\])|(?<![\w$.])textFlag\s*\(\s*args\s*,\s*'([^']+)'\s*\)/g;
function flagsOf(file: string): Set<string> {
  if (!isCodeFile(file) || !existsSync(join(PLUGIN_ROOT, file))) return new Set();
  const text = read(file);
  const libs = imports(file, text).filter((libPath: string) => libPath.startsWith('bin/lib/') && isCodeFile(libPath) && existsSync(join(PLUGIN_ROOT, libPath)));
  // A mention of args.mjs or args.ts in a comment is not an option read.
  return new Set([text, ...libs.map(read)].flatMap((source: string) => [...source.matchAll(FLAG_READ_RE)]
    .map(([, dot, bracket, reader]: RegExpMatchArray) => dot ?? bracket ?? required(reader, 'flagsOf: expected an option name')).filter((flag: string) => flag !== 'mjs' && flag !== 'ts')));
}

// The universe: tracked and untracked files that are not ignored and still exist (a tracked file
// that .gitignore lists, such as a force-added spec, is ignored too). Names resolve from files.
function repoFiles() {
  const ignored = new Set(lsFiles('--cached', '--ignored'));
  return lsFiles('--cached', '--others').filter((repoFile: string) => !ignored.has(repoFile) && existsSync(join(PLUGIN_ROOT, repoFile))).sort();
}

export function context(): Context {
  const files = repoFiles();
  const entry = files.includes('bin/research-vault.ts') ? 'bin/research-vault.ts' : 'bin/research-vault.mjs';
  const dispatches = read(entry).matchAll(/^\s+(\w+): \(\) => import\(\s*['"](\.{1,2}\/[^'"]+)['"]/gm);
  const commandFiles = Object.fromEntries<string>([...dispatches].map(([, cmd, path]: RegExpMatchArray) => [
    required(cmd, 'context: expected a command name'),
    posix.join(posix.dirname(entry), required(path, 'context: expected a command path')),
  ]));
  const commands = Object.keys(commandFiles);
  const pkg = parseJson(read('package.json'));
  if (pkg === null) throw new Error('context: expected a non-null package.json');
  const scripts = Object.keys(isRecord(pkg) ? pkg.scripts ?? {} : {});
  const names: Context['names'] = {};
  for (const repoFile of files) {
    if (/^agents\/[^/]+\.md$/.test(repoFile)) names[String(fmName(read(repoFile)))] = { kind: 'invokes-agent', file: repoFile };
    else if (/^skills\/[^/]+\/SKILL\.md$/.test(repoFile)) names[String(fmName(read(repoFile)))] = { kind: 'invokes-skill', file: repoFile };
    else if (/^commands\/[^/]+\.md$/.test(repoFile)) names[posix.basename(repoFile, '.md')] = { kind: 'invokes-command', file: repoFile };
  }
  const topDirs = [...new Set(files.filter((repoFile: string) => repoFile.includes('/')).map((repoFile: string) => repoFile.slice(0, repoFile.indexOf('/'))))];
  const rootFiles = files.filter((repoFile: string) => !repoFile.includes('/'));
  const flags = Object.fromEntries<Set<string>>(Object.entries(commandFiles).map(([command, file]: [string, string]) => [command, flagsOf(file)]));
  return { files, commands, commandFiles, scripts, names, topDirs, rootFiles, flags };
}

// A quoted top-level directory as a call argument followed by further quoted segments (the join(root,
// 'schema', 'x.json') form), or a single-quoted path literal. A directory expands to every file under it.
function reads(text: string, ctx: Pick<Context, 'topDirs' | 'files'>) {
  // ponytail: docs/ is also the layout test/gate.test.mjs gives its temp repos, so literals under it
  // are skipped; a test that reads docs/ would go unseen.
  const dirs = ctx.topDirs.filter((topDir: string) => topDir !== 'docs').map(esc).join('|');
  const out = [...text.matchAll(new RegExp(`(?<=[(,]\\s*)'(${dirs})'((?:,\\s*'[^']+')*)`, 'g'))]
    .map(([, dir, suffix]: RegExpMatchArray) => posix.join(required(dir, 'reads: expected a directory'),
      ...[...required(suffix, 'reads: expected path arguments').matchAll(/'([^']+)'/g)]
        .map(([, segment]: RegExpMatchArray) => required(segment, 'reads: expected a path segment'))));
  out.push(...[...text.matchAll(new RegExp(`'((?:${dirs})/[^'\\n*]*\\.(?:${READ_EXT}))'`, 'g'))]
    .map(([, path]: RegExpMatchArray) => required(path, 'reads: expected a path')));
  return out.flatMap((readPath: string) => { const under = ctx.files.filter((repoFile: string) => repoFile.startsWith(readPath + '/')); return under.length ? under : [readPath]; });
}

function documents(file: string, text: string, ctx: Pick<Context, 'topDirs' | 'rootFiles'>) {
  const strippedText = text.replaceAll('${CLAUDE_PLUGIN_ROOT}/', ' ').replaceAll('${CLAUDE_PROJECT_DIR}/', ' ');
  const dirs = ctx.topDirs.map(esc).join('|');
  const out = [...strippedText.matchAll(new RegExp(`(?<![\\w./-])(?:${dirs})/[\\w./-]*\\.(?:${DOC_EXT})(?![\\w-])`, 'g'))].map((match: RegExpMatchArray) => match[0]);
  out.push(...[...strippedText.matchAll(new RegExp(`(?<![\\w./-])(?:${ctx.rootFiles.map(esc).join('|')})(?![\\w-])`, 'g'))].map((match: RegExpMatchArray) => match[0]));
  out.push(...[...strippedText.matchAll(/(?<![\w./-])meta\/[\w./-]*\.(?:md|json|yml)(?![\w-])/g)].map((match: RegExpMatchArray) => 'vault-template/' + match[0]));
  out.push(...[...strippedText.matchAll(/\]\(([^)\s#]+)/g)].map(([, path]: RegExpMatchArray) => required(path, 'documents: expected a link target')).filter((linkTarget: string) => !/^[a-z]+:/.test(linkTarget))
    .map((linkTarget: string) => posix.normalize(posix.join(posix.dirname(file), linkTarget))));
  return out;
}

// Code regions: inline spans and fenced lines in markdown, lines (minus the key) in YAML, string
// values in JSON. Running prose is never an invocation.
function codeRegions(file: string, text: string) {
  const fileExtension = extensionOf(file);
  // A JSON string is code when it is a command line; titles and descriptions are prose.
  if (fileExtension === '.json') return [...text.matchAll(/"((?:\$|node)\s(?:[^"\\]|\\.)*)"/g)]
    .map(([, line]: RegExpMatchArray) => required(line, 'codeRegions: expected a JSON command'));
  if (fileExtension === '.yml') return text.split('\n').map((line: string) => line.replace(/^\s*(?:-\s*)?[\w-]+:\s*/, ''));
  const out: string[] = [];
  const prose = text.replace(/^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```/gm, (_: string, body: string) => { out.push(...body.split('\n')); return ''; });
  out.push(...[...prose.matchAll(/`([^`\n]+)`/g)].map(([, span]: RegExpMatchArray) => required(span, 'codeRegions: expected inline code')));
  return out;
}

// An invocation starts its region: `research-vault <cmd>` or `research-vault.mjs <cmd>` (also
// `.ts`), after an optional `$`, `node` and path, or a bare command word.
const CLI_RE = /^(?:\$\s+)?(?:node\s+)?(?:"?[^\s"]*\/)?research-vault(?:\.(?:mjs|ts)"?)?\s+(\S+)(.*)$/;
function invocation(region: string, ctx: Pick<Context, 'commands'>): [string, string] | null {
  const cliMatch = region.trim().match(CLI_RE);
  if (cliMatch) {
    const [, command, options] = cliMatch;
    const cmd = required(command, 'invocation: expected a command name');
    return /^[<[-]/.test(cmd) ? null : [cmd, required(options, 'invocation: expected command arguments')]; // <command>, [options] and --help are not command words
  }
  const [first, ...rest] = region.trim().split(/\s+/);
  const cmd = required(first, 'invocation: expected the first split element');
  return ctx.commands.includes(cmd) ? [cmd, rest.join(' ')] : null;
}

const NPM_TEST_GROUP = 2;

// Every edge one file contributes. Exported so test/deps.test.mjs can feed it one syntax at a time.
export function extract(file: string, text: string, ctx: Omit<Context, 'commandFiles' | 'scripts'> = context()): ExtractedEdge[] {
  const fileExtension = extensionOf(file), edges: ExtractedEdge[] = [];
  const add = (kind: ExtractedEdgeKind, to: string) => edges.push({ from: file, kind, to });
  if (UNSCANNED.has(file)) return edges;
  if (isCodeFile(file)) {
    for (const to of imports(file, text)) add(file.startsWith('test/') ? 'tests' : 'import', to);
    if (fileExtension !== '.js') for (const to of reads(text, ctx)) add('reads', to);
    return edges;
  }
  if (file === 'hooks/hooks.json') {
    for (const [, path] of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"\s]+)/g)) add('registers', required(path, 'extract: expected a hook path'));
    return edges;
  }
  if (!['.md', '.yml', '.json'].includes(fileExtension) && file !== 'bin/research-vault') return edges;
  for (const to of documents(file, text, ctx)) add('documents', to);
  if (fileExtension === '.md') {
    const names = [...text.matchAll(/research-vault:([a-z-]+)/g)].map(([, name]: RegExpMatchArray) => required(name, 'extract: expected an agent name'));
    names.push(...[...text.matchAll(/`\/?(research-[a-z-]+)`/g)]
      .map(([, name]: RegExpMatchArray) => required(name, 'extract: expected a skill or command name')).filter((targetName: string) => targetName !== 'research-vault'));
    for (const targetName of names) {
      const target = ctx.names[targetName];
      target ? add(target.kind, target.file) : add('invokes-unknown', targetName);
    }
  }
  if (fileExtension === '.md' || fileExtension === '.yml') for (const npmMatch of text.matchAll(/npm (?:run ([\w:-]+)|(test)\b)/g)) add('npm', `npm:${npmMatch[1] ?? npmMatch[NPM_TEST_GROUP]}`);
  for (const region of codeRegions(file, text)) {
    const hit = invocation(region, ctx);
    if (!hit) continue;
    const [cmd, rest] = hit;
    add('invokes-cli', `cli:${cmd}`);
    const flags = ctx.flags[cmd];
    if (flags) for (const [, option] of rest.matchAll(/--([a-z][\w-]*)/g)) {
      const flag = required(option, 'extract: expected an option name');
      if (!flags.has(flag)) add('invokes-cli', `cli:${cmd} --${flag}`);
    }
  }
  return edges;
}

export function build(ctx: Context = context(), readFile: (file: string) => string = read): Graph {
  const nodes = new Set([...ctx.files, ...ctx.commands.map((command: string) => `cli:${command}`), ...ctx.scripts.map((script: string) => `npm:${script}`)]);
  const seen = new Set<string>(), edges: Edge[] = [];
  const add = (edge: Edge) => { const edgeKey = `${edge.from}\0${edge.kind}\0${edge.to}`; if (!seen.has(edgeKey)) { seen.add(edgeKey); edges.push(edge); } };
  for (const repoFile of ctx.files) if (EXTRACTED.has(extensionOf(repoFile))) for (const extractedEdge of extract(repoFile, readFile(repoFile), ctx)) add(extractedEdge);
  for (const command of ctx.commands) add({ from: `cli:${command}`, kind: 'dispatches', to: ctx.commandFiles[command] });
  for (const [firstEndpoint, secondEndpoint, why] of COUPLINGS) { add({ from: firstEndpoint, kind: 'couples', to: secondEndpoint, why }); add({ from: secondEndpoint, kind: 'couples', to: firstEndpoint, why }); }
  const broken = edges.filter((candidateEdge: Edge) => candidateEdge.to === undefined || !nodes.has(candidateEdge.to));
  return { nodes, edges, broken };
}

// Distance-1 dependents of an id, one line each: `<kinds> <from>`, with the reason for a coupling.
export function dependents(id: string, { edges }: { edges: readonly Edge[] }): string[] {
  const by = new Map<string, Dependent>();
  for (const incomingEdge of edges.filter((edge: Edge) => edge.to === id)) {
    const dependent = by.get(incomingEdge.from) ?? { kinds: new Set(), why: undefined };
    dependent.kinds.add(incomingEdge.kind); dependent.why ??= incomingEdge.why; by.set(incomingEdge.from, dependent);
  }
  return [...by].sort(([leftSource]: [string, Dependent], [rightSource]: [string, Dependent]) => leftSource < rightSource ? -1 : 1).map(([from, dependent]: [string, Dependent]) => `${[...dependent.kinds].sort().join(',')} ${from}${dependent.why ? `: ${dependent.why}` : ''}`);
}

// Tarjan's search emits strongly connected groups in dependency-first order.
function importGroups(outgoing: ReadonlyMap<string, readonly string[]>) {
  const indices = new Map<string, number>(), active = new Set<string>(), stack: string[] = [], groups: string[][] = [];
  function visit(file: string): number {
    const index = indices.size;
    indices.set(file, index);
    active.add(file);
    stack.push(file);
    let low = index;
    for (const to of required(outgoing.get(file), 'importGroups: expected an adjacency list')) {
      if (!indices.has(to)) low = Math.min(low, visit(to));
      else if (active.has(to)) low = Math.min(low, required(indices.get(to), 'importGroups: expected an active file index'));
    }
    if (low === index) {
      const group = [];
      let member: string;
      do {
        member = required(stack.pop(), 'importGroups: expected a stack member');
        active.delete(member);
        group.push(member);
      } while (member !== file);
      groups.push(group);
    }
    return low;
  }
  for (const file of outgoing.keys()) if (!indices.has(file)) visit(file);
  return groups;
}

function printOrder() {
  const files = repoFiles().filter((filePath: string) => /^(?:bin|hooks|mcp|scripts|skills)\//.test(filePath) && isCodeFile(filePath));
  const code = new Set(files);
  // Read imports directly so the order includes this script's imports despite UNSCANNED.
  const outgoing = new Map(files.map((filePath: string) => [filePath, imports(filePath, read(filePath)).filter((to: string) => code.has(to))]));
  const groups = importGroups(outgoing);
  const cycles = groups.filter(([firstMember, ...rest]: string[]) => {
    if (rest.length) return true;
    const file = required(firstMember, 'printOrder: expected a group member');
    return required(outgoing.get(file), 'printOrder: expected an adjacency list').includes(file);
  })
    .map((group: string[]) => group.sort().join(', ')).sort();
  if (cycles.length) {
    console.error(['Cyclic import groups:', ...cycles].join('\n'));
    return EXIT_FAIL;
  }
  const levels = new Map<string, number>();
  for (const [member] of groups) {
    const file = required(member, 'printOrder: expected a group member');
    const imports = required(outgoing.get(file), 'printOrder: expected an adjacency list');
    levels.set(file, imports.reduce((level: number, to: string) => Math.max(level, required(levels.get(to), 'printOrder: expected a dependency level') + 1), 0));
  }
  // The file list is already in code-unit order, which the stable sort preserves within levels.
  for (const file of files.sort((leftFile: string, rightFile: string) => required(levels.get(leftFile), 'printOrder: expected an import level') -
    required(levels.get(rightFile), 'printOrder: expected an import level'))) console.log(`${levels.get(file)}\t${file}`);
  return EXIT_OK;
}

const CLI_ARG_INDEX = 2;

// Entry point for this script, called by the guard below when started directly and by the launcher after conversion.
export function main(): void {
  const arg = process.argv[CLI_ARG_INDEX];
  if (arg === '--hook') {
    let input = '';
    process.stdin.on('data', (chunk: Buffer | string) => input += chunk);
    process.stdin.on('end', () => {
      try {
        const payload = parseJson(input || '{}');
        const toolInput = isRecord(payload) ? payload.tool_input : undefined;
        const filePath = isRecord(toolInput) ? toolInput.file_path : undefined;
        const edited = typeof filePath === 'string' ? filePath : '';
        const rel = relative(PLUGIN_ROOT, edited).replace(/\\/g, '/');
        const deps = edited && !rel.startsWith('..') ? dependents(rel, build()) : [];
        if (deps.length) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `Files that depend on ${rel}: ${deps.join('; ')}` } }) + '\n');
      } catch { /* never block edits */ }
      process.exit(EXIT_OK);
    });
  } else if (arg === '--order') {
    process.exitCode = printOrder();
  } else if (arg) {
    for (const line of dependents(arg, build())) console.log(line);
  } else {
    const { broken } = build();
    for (const brokenEdge of broken) console.log(`${brokenEdge.kind} ${brokenEdge.from} -> ${brokenEdge.to}`);
    process.exit(broken.length ? EXIT_FAIL : EXIT_OK);
  }
}
