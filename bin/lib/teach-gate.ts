import { dirname } from 'node:path';
import { isLessonWorkspace } from './lesson-format.ts';
import { codeProvider } from './codelinks.ts';
import { createGate } from './gate.ts';
import type { GateSetup } from './gate.ts';
import type { GateFormatProvider } from './gate-contract.ts';
import { markdownProvider } from './gate-markdown.ts';
import { blockProvider, findWorkspaces, pageDeps, referencedImages, referencedScripts, WORKSPACE_GATE_FILES } from './gate-html.ts';
import { isShortPage, shortProvider } from './short-gate.ts';

// Try code, a page with data-block elements, short lesson and Markdown in that order. Short paths without
// steps use the whole-draft fallback.
const teachingMarkdownProvider: GateFormatProvider = (draft) =>
  draft.page && isShortPage(draft.page) ? undefined : markdownProvider(draft);

const teachingSetup: GateSetup = {
  providers: [codeProvider, blockProvider, shortProvider, teachingMarkdownProvider],
  acceptsLegacyWholePass: isShortPage,
  logFolder: page => {
    for (let folder = dirname(page); dirname(folder) !== folder; folder = dirname(folder)) {
      if (isLessonWorkspace(folder)) return folder;
    }
    return null;
  },
  files: {
    workspace: { find: findWorkspaces, globs: WORKSPACE_GATE_FILES },
  },
  dependencies: {
    referencedImages,
    referencedScripts,
    pageDeps,
  },
};

export const teachGate = createGate(teachingSetup);
