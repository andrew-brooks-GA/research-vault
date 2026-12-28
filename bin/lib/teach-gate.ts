import { dirname } from 'node:path';
import { isLessonWorkspace } from './lesson-format.ts';
import { codeProvider } from './codelinks.ts';
import { isFitScratchPath } from './fit-store.ts';
import { createGate } from './gate.ts';
import type { GateSetup } from './gate.ts';
import type { GateFormatProvider } from './gate-contract.ts';
import { markdownProvider } from './gate-markdown.ts';
import { findWorkspaces, lessonLedgerKeyAlias, lessonProvider, pageDeps, referencedImages, referencedScripts, taskFile, WORKSPACE_GATE_FILES } from './lesson-gate.ts';
import { isShortPage, shortProvider } from './short-gate.ts';

// Try code, long lesson, short lesson and Markdown in that order. Short paths without
// steps use the whole-draft fallback.
const teachingMarkdownProvider: GateFormatProvider = (draft) =>
  draft.page && isShortPage(draft.page) ? undefined : markdownProvider(draft);

const teachingSetup: GateSetup = {
  providers: [codeProvider, lessonProvider, shortProvider, teachingMarkdownProvider],
  acceptsLegacyWholePass: isShortPage,
  logFolder: page => {
    for (let folder = dirname(page); dirname(folder) !== folder; folder = dirname(folder)) {
      if (isLessonWorkspace(folder)) return folder;
    }
    return null;
  },
  files: {
    isSkippedDirectory: isFitScratchPath,
    ledgerKeyAlias: lessonLedgerKeyAlias,
    workspace: { find: findWorkspaces, globs: WORKSPACE_GATE_FILES },
  },
  dependencies: {
    referencedImages,
    referencedScripts,
    taskFile,
    pageDeps,
  },
};

export const teachGate = createGate(teachingSetup);
