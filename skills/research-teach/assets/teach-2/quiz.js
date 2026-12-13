export const ASSET_BUNDLE = 'teach-2';

// Lesson quiz widget. Pure functions are importable from Node; DOM code runs only when document exists.

const TERMINAL = 'Tell me your score in the terminal.';

// Fisher-Yates over displayed positions; `order[k]` is the authored index of displayed option k.
export function shuffleOptions(item, rand = Math.random) {
  const order = item.options.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return {
    ...item,
    options: order.map((i) => item.options[i]),
    why: order.map((i) => item.why?.[i]),
    correct: order.indexOf(item.correct),
    order,
  };
}

// Only answered retrieval/final questions enter the grade. Skips carry no answer.
export function grade(items, questions) {
  const graded = items.filter((item) => item.role !== 'opening');
  const answered = graded.filter((item) => questions[item.id]?.state === 'answered');
  return {
    total: graded.length,
    answered: answered.length,
    correct: answered.filter((item) => questions[item.id].answer === item.correct).length,
    skipped: graded.filter((item) => questions[item.id]?.state === 'skipped').length,
  };
}

// The lesson id from a served path (/lessons/<id>.html), else the fallback, else null.
export function lessonIdFrom(pathname, fallback) {
  return /^\/lessons\/(\d{4}-[a-z][a-z0-9-]*)\.html$/.exec(pathname ?? '')?.[1] ?? fallback ?? null;
}

export function answerLengthSpread(item) {
  const lens = item.options.map((o) => o.length);
  return Math.max(...lens) / Math.max(1, Math.min(...lens));
}

// The previous and next entries around `id` in the served lesson list (null at the ends or when absent).
export function neighbours(lessons, id) {
  const i = lessons.findIndex((l) => l.id === id);
  return { prev: i > 0 ? lessons[i - 1] : null, next: i >= 0 && i < lessons.length - 1 ? lessons[i + 1] : null };
}

// Spec 22 D6.6: `line N of M` for the lesson's PATH.md line, or null when /lessons.json has no line for it.
export function pathPosition(index, id) {
  const line = (index.lessons ?? []).find((l) => l.id === id)?.line;
  return Number.isInteger(line) && Number.isInteger(index.lines) ? `line ${line} of ${index.lines}` : null;
}

// Format 2 questions stay in page order, including each segment's opening.
export function mergeQuizzes(parts) {
  return [...parts];
}

// Spec 22 D6.5: the visible text a revealed option carries, so colour is not the only signal.
export function answerMark(chosen, correct) {
  return chosen === correct ? 'Correct' : 'Not this one';
}

// Spec 48 D4: the results file of an exported copy, the one shape `teach attempt import` accepts.
export function resultsFile(identity, attempts) {
  return JSON.stringify({ format: 'research-vault-attempts', version: 2,
    course: identity.course, export: identity.export, attempts }, null, 2) + '\n';
}

export function exportedLessonState(initial, storage) {
  const key = `research-vault-state:${initial.course}:${initial.export}:${initial.lesson}`;
  let restored = initial, failed = false;
  try { storage ??= globalThis.localStorage; } catch { failed = true; }
  try {
    const prior = JSON.parse(storage.getItem(key) ?? 'null');
    if (prior && prior.course === initial.course && prior.export === initial.export && prior.lesson === initial.lesson) {
      restored = { ...initial, attempts: prior.attempts ?? [], questions: {}, steps: {}, position: prior.position ?? initial.position };
      for (const [id, entry] of Object.entries(prior.questions ?? {})) if (entry.revision === initial.questionRevisions[id]) restored.questions[id] = entry;
      for (const [id, entry] of Object.entries(prior.steps ?? {})) if (entry.revision === initial.stepRevisions?.[id]) restored.steps[id] = entry;
    }
  } catch { failed = true; }
  const state = createLessonState(restored, (_operation, value) => {
    try { if (failed) throw Error('unavailable'); storage.setItem(key, JSON.stringify(value)); state.status = 'Saved in this browser.'; }
    catch { failed = true; state.status = 'Not saved in this browser.'; }
    state.notify();
  });
  if (failed) state.status = 'Not saved in this browser.';
  const attempt = () => ({ lesson: initial.lesson, at: new Date().toISOString(), answers: structuredClone(state.value.questions),
    skipped: Object.entries(state.value.questions).filter(([, entry]) => entry.state === 'skipped').map(([id]) => id), checks: null,
    resume: { position: structuredClone(state.value.position), steps: structuredClone(state.value.steps) } });
  state.finalize = () => {
    state.value.attempts ??= [];
    state.value.attempts.push(attempt());
    try { if (failed) throw Error('unavailable'); storage.setItem(key, JSON.stringify(state.value)); state.status = 'Saved in this browser.'; }
    catch { failed = true; state.status = 'Not saved in this browser.'; }
    state.notify();
  };
  state.download = () => {
    const history = state.value.attempts ?? [], current = attempt(), last = history.at(-1);
    const changed = !last || JSON.stringify([last.answers, last.resume]) !== JSON.stringify([current.answers, current.resume]);
    return resultsFile(initial, changed ? [...history, current] : history);
  };
  state.importResults = text => {
    try {
      const file = JSON.parse(text);
      if (file.format !== 'research-vault-attempts' || file.version !== 2 || file.course !== initial.course || typeof file.export !== 'string' || !Array.isArray(file.attempts) || !file.attempts.length) return false;
      const accepted = [];
      for (const row of file.attempts) {
        if (row.lesson !== initial.lesson || !row.answers || typeof row.answers !== 'object' || Array.isArray(row.answers) || !Array.isArray(row.skipped) || typeof row.at !== 'string' || !Number.isFinite(Date.parse(row.at))) return false;
        for (const [id, answer] of Object.entries(row.answers)) {
          if (!Object.hasOwn(initial.questionRevisions, id) || answer.revision !== initial.questionRevisions[id] ||
              (answer.state !== 'skipped' && !(answer.state === 'answered' && Number.isInteger(answer.answer) && answer.answer >= 0 && answer.answer < initial.questionOptions[id]))) return false;
        }
        const skipped = Object.entries(row.answers).filter(([, answer]) => answer.state === 'skipped').map(([id]) => id).sort();
        if (JSON.stringify(skipped) !== JSON.stringify([...row.skipped].sort())) return false;
        let checks = null;
        if (row.checks !== null) {
          if (!row.checks || row.checks.revision !== initial.checkRevision || !initial.checkIds ||
              !['passed', 'failed', 'unreached'].every(key => Array.isArray(row.checks[key]))) return false;
          const ids = [...row.checks.passed, ...row.checks.failed, ...row.checks.unreached];
          if (new Set(ids).size !== ids.length || JSON.stringify(ids.sort()) !== JSON.stringify([...initial.checkIds].sort())) return false;
          checks = { revision: row.checks.revision, passed: row.checks.passed, failed: row.checks.failed, unreached: row.checks.unreached };
        }
        const steps = {};
        for (const [id, step] of Object.entries(row.resume?.steps ?? {})) {
          if (step.revision !== initial.stepRevisions[id] || typeof step.completed !== 'boolean') return false;
          steps[id] = { revision: step.revision, completed: step.completed, by: 'learner' };
        }
        const position = row.resume?.position ?? initial.position;
        if (!initial.segments?.includes(position.segment)) return false;
        accepted.push({ lesson: row.lesson, at: row.at, answers: row.answers, skipped, checks, resume: { position: { segment: position.segment }, steps } });
      }
      const latest = accepted.at(-1);
      state.value.questions = structuredClone(latest.answers);
      state.value.steps = structuredClone(latest.resume.steps);
      state.value.position = structuredClone(latest.resume.position);
      state.value.attempts = [...(state.value.attempts ?? []), ...accepted];
      try { if (failed) throw Error('unavailable'); storage.setItem(key, JSON.stringify(state.value)); state.status = 'Saved in this browser.'; }
      catch { failed = true; state.status = 'Not saved in this browser.'; }
      state.notify(); return true;
    } catch { return false; }
  };
  return state;
}

// Export mode: <body data-export="<key>">, set only on a page `teach export` writes; undefined when served.
const exportKey = () => document.body.dataset.export;
const STORE = 'research-vault-attempts:';
const held = []; // attempts the browser would not store, kept for the Export my results file
// A page teach serve sent: not an exported copy, and on the server's own origin.
const served = () => exportKey() === undefined && /^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin);
const COPY_FEEDBACK_MS = 1500;

// The attempts stored under the workspace key: [] when none, null when storage cannot be read.
function stored() {
  try {
    const v = JSON.parse(localStorage.getItem(STORE + exportKey()) ?? '[]');
    return Array.isArray(v) ? v.filter((a) => a && typeof a === 'object') : null;
  } catch { return null; }
}

async function saveLocal({ lesson, answers }, { total, wrong }) {
  const attempt = { lesson, answers, at: new Date().toISOString(), total, wrong };
  const prior = stored();
  try {
    if (prior === null) throw new Error('storage unreadable'); // never overwrite what cannot be read
    localStorage.setItem(STORE + exportKey(), JSON.stringify([...prior, attempt]));
    return 'Saved in this browser.';
  } catch {
    held.push(attempt);
    return 'Not saved in this browser.';
  }
}

function exportButton() {
  const btn = el('button', 'quiz-export', 'Export my results');
  btn.type = 'button';
  btn.addEventListener('click', () => {
    const key = exportKey();
    const s = new Date().toISOString();
    const a = el('a');
    a.href = URL.createObjectURL(new Blob([resultsFile(key, [...(stored() ?? []), ...held])], { type: 'application/json' }));
    a.download = `results-${key}-${s.slice(0, 10).replaceAll('-', '')}-${s.slice(11, 19).replaceAll(':', '')}.json`;
    document.body.append(a);
    a.click();
    a.remove();
  });
  return btn;
}

// progress.html of an exported copy: the attempts this browser holds, lesson linked, date and score.
function renderLocalProgress(section) {
  const attempts = [...(stored() ?? []), ...held];
  const table = el('table', 'progress');
  const head = el('tr');
  for (const h of ['lesson', 'date', 'score']) head.append(el('th', null, h));
  table.append(head);
  for (const a of attempts) {
    const link = el('a', null, String(a.lesson));
    link.href = `lessons/${encodeURIComponent(String(a.lesson))}.html`;
    const cell = el('td');
    cell.append(link);
    const score = Number.isInteger(a.total) && Array.isArray(a.wrong) ? `${a.total - a.wrong.length}/${a.total}` : '';
    const row = el('tr');
    row.append(cell, el('td', null, String(a.at ?? '').slice(0, 10)), el('td', null, score));
    table.append(row);
  }
  section.append(attempts.length ? table : el('p', null, 'No attempts saved in this browser.'), exportButton());
}

export async function renderNav() {
  if (exportKey() !== undefined) return; // an exported page carries its nav built in; never fetch /lessons.json
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin)) return;
  let index;
  try {
    const res = await fetch('/lessons.json');
    if (!res.ok) return;
    index = await res.json();
  } catch { return; }
  const id = lessonIdFrom(location.pathname, document.body.dataset.lesson);
  // Stage C P14: the lesson's latest recorded attempt, worded as the Progress page's latest cell; none recorded, no line.
  // A task lesson has a second row after its quiz row, so the last row that holds an attempt is the one read.
  let latest;
  try {
    const res = await fetch('/progress.json');
    if (res.ok) latest = ((await res.json()).lessons ?? []).filter((l) => l.id === id && l.latest).at(-1)?.latest;
  } catch { /* the bar goes without the line */ }
  const { prev, next } = neighbours(index.lessons ?? [], id);
  const nav = el('nav', 'lesson-nav');
  const link = (href, text, cls) => { const a = el('a', cls, text); a.href = href; return a; };
  nav.append(link('/', 'All lessons', 'lesson-nav-index'));
  nav.append(link('/progress', 'Progress', 'lesson-nav-progress'));
  nav.append(link('/assets/teach-2/reading.html', 'How to read', 'lesson-nav-reading'));
  if (prev) nav.append(link(prev.path, `\u2190 ${prev.title}`, 'lesson-nav-prev'));
  const pos = pathPosition(index, id);
  if (pos) nav.append(el('span', 'lesson-nav-line', pos));
  if (latest) nav.append(el('span', 'lesson-nav-latest', `Latest attempt recorded on ${latest.date}`));
  if (next) nav.append(link(next.path, `${next.title} \u2192`, 'lesson-nav-next'));
  document.body.prepend(nav);
}

async function postAttempt(payload) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin)) return null;
  try {
    const res = await fetch('/attempt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    const r = await res.json();
    return Number.isInteger(r.score) ? `recorded ${r.id}: ${r.score}/${r.total}` : null;
  } catch {
    return null;
  }
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// Renderers share this seam; workspace persistence does not depend on browser storage.
export function createLessonState(initial = { questions: {}, steps: {}, position: {} }, persist = () => {}) {
  const value = structuredClone(initial);
  const listeners = [];
  const state = {
    value, loaded: true, status: '', conflicts: 0,
    notify() { for (const listener of listeners) listener(); },
    subscribe(listener) { listeners.push(listener); listener(); },
    replace(next) { for (const key of Object.keys(value)) delete value[key]; Object.assign(value, structuredClone(next)); state.notify(); },
    change(kind, id, entry) {
      if (!state.loaded) return;
      const revision = kind === 'questions' ? value.questionRevisions?.[id] : value.stepRevisions?.[id];
      const saved = revision ? { ...entry, revision } : entry;
      if (kind === 'clear-question') delete value.questions[id];
      else if (kind === 'position') value.position = entry;
      else value[kind][id] = saved;
      state.notify();
      persist({ kind, id, entry }, value);
    },
    download() { return JSON.stringify(value, null, 2) + '\n'; },
    settled: async () => {},
  };
  return state;
}

export function workspaceLessonState(lesson, transport = fetch) {
  let queue = Promise.resolve(), generation = 0, writable = false, unsaved = false;
  const endpoint = `/lesson-state?lesson=${encodeURIComponent(lesson)}`;
  const load = async () => {
    const response = await transport(endpoint);
    if (!response.ok) throw new Error('state unavailable');
    return response.json();
  };
  const state = createLessonState(undefined, operation => {
    const own = generation;
    queue = queue.then(async () => {
      if (own !== generation) return;
      try {
        if (!writable) throw new Error('state unavailable');
        const response = await transport('/lesson-state', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lesson, contentRevision: state.value.contentRevision, revision: state.value.revision, operation }) });
        if (response.status === 409) {
          generation++; state.conflicts++; state.loaded = false; state.notify();
          const current = await load();
          if (current.contentRevision !== state.value.contentRevision) {
            state.status = 'Lesson changed. Reload this page.'; state.notify(); return;
          }
          state.replace(current); state.status = 'State changed in another tab. Loaded current state.';
          state.loaded = true; state.notify(); return;
        }
        if (!response.ok) throw new Error('save failed');
        const current = await response.json();
        state.value.revision = current.revision;
        state.status = unsaved ? 'Not saved' : 'Saved';
      } catch { unsaved = true; state.status = 'Not saved'; }
      state.notify();
    });
  });
  state.loaded = false;
  state.settled = () => queue;
  state.ready = load().then(value => { state.replace(value); writable = true; })
    .catch(() => { state.status = 'Not saved'; })
    .finally(() => { state.loaded = true; state.notify(); });
  return state;
}

export function renderQuiz(parts, { rand = Math.random, submit = postAttempt, state = createLessonState(), enabled = true } = {}) {
  const items = parts.flatMap((part) => part.items);
  const result = el('p', 'quiz-result');
  result.setAttribute('role', 'status');
  const saved = el('p', 'quiz-save');
  saved.setAttribute('role', 'status');
  const appendix = el('section', 'quiz-appendix');
  appendix.append(el('h2', null, 'Answers and explanations'));
  let submitted = false;
  for (const part of parts) {
    const root = el('div', 'quiz');
    for (const authored of part.items) {
      const item = shuffleOptions(authored, rand);
      const box = el('div', 'quiz-item');
      box.id = item.id;
      box.dataset.questionRole = item.role;
      box.setAttribute('role', 'group');
      const question = el('p', 'quiz-q', item.q);
      // A label avoids inventing an HTML ID that could collide with an authored local ID.
      box.setAttribute('aria-label', item.q);
      box.append(question);
      const why = el('p', 'quiz-why');
      why.setAttribute('role', 'status');
      const buttons = item.options.map((text, index) => {
        const button = el('button', 'quiz-option', text);
        button.type = 'button';
        button.disabled = !enabled;
        button.addEventListener('click', async () => {
          if (!enabled || !state.loaded || state.value.questions[item.id]?.state === 'answered') return;
          state.change('questions', item.id, { state: 'answered', answer: item.order[index] });

        });
        box.append(button);
        return button;
      });
      const skip = el('button', 'quiz-skip', 'Skip');
      skip.type = 'button';
      skip.disabled = !enabled;
      skip.addEventListener('click', () => {
        if (!enabled || !state.loaded || state.value.questions[item.id]?.state === 'answered') return;
        state.change('questions', item.id, { state: 'skipped' });
      });
      box.append(skip, why);
      state.subscribe(() => {
        const entry = state.value.questions[item.id];
        skip.disabled = !enabled || !state.loaded;
        const answered = entry?.state === 'answered';
        for (const [index, button] of buttons.entries()) {
          button.disabled = !enabled || !state.loaded;
          const chosen = answered && entry.answer === item.order[index];
          button.textContent = chosen ? `${answerMark(index, item.correct)}: ${item.options[index]}` : item.options[index];
          button.className = `quiz-option${chosen ? index === item.correct ? ' correct' : ' wrong' : ''}`;
          button.setAttribute('aria-disabled', String(answered));
        }
        skip.setAttribute('aria-disabled', String(!!entry));
        why.textContent = answered ? item.why[item.order.indexOf(entry.answer)] ?? '' : entry?.state === 'skipped' ? 'Skipped' : state.value.changedQuestions?.includes(item.id) ? 'This question changed. Answer it again.' : '';
      });
      const printed = el('div', 'quiz-print');
      printed.append(el('p', null, authored.q));
      const options = el('ol');
      for (const option of authored.options) options.append(el('li', null, option));
      printed.append(options);
      root.append(box, printed);
      const answer = el('div', 'quiz-answer');
      answer.append(el('h3', null, authored.q), el('p', null, `${authored.options[authored.correct]}: ${authored.why[authored.correct]}`));
      appendix.append(answer);
    }
    part.container.append(root);
  }
  const finish = el('button', 'quiz-finish', 'Finalize attempt');
  finish.type = 'button';
  finish.addEventListener('click', async () => {
    if (!enabled || !state.loaded || submitted) return;
    submitted = true; finish.disabled = true;
    const answers = structuredClone(state.value.questions), conflicts = state.conflicts;
    await state.settled();
    if (state.conflicts !== conflicts || !state.loaded) { submitted = false; state.notify(); return; }
    if (exportKey() !== undefined) { state.finalize?.(); saved.textContent = state.status || 'Use Download answers to keep this attempt.'; submitted = false; finish.disabled = false; return; }
    const reply = await submit({ lesson: lessonIdFrom(location.pathname, document.body.dataset.lesson), answers });
    saved.textContent = reply ? `${state.status === 'Not saved' ? 'Not saved. ' : ''}Attempt recorded.` : 'Not saved';
    submitted = false; finish.disabled = false;
    finish.textContent = 'Record another attempt';
  });
  const retry = el('button', 'quiz-retry', 'Retry questions');
  retry.type = 'button';
  retry.addEventListener('click', () => {
    if (!enabled || !state.loaded || submitted) return;
    for (const item of items) if (state.value.questions[item.id]) state.change('clear-question', item.id, {});
  });
  const download = el('button', 'quiz-download', 'Download answers');
  download.type = 'button';
  download.addEventListener('click', () => {
    const link = el('a');
    const url = URL.createObjectURL(new Blob([state.download()], { type: 'application/json' }));
    link.href = url; link.download = `lesson-state-${document.body.dataset.lesson}.json`;
    document.body.append(link); link.click(); link.remove(); URL.revokeObjectURL(url);
  });
  state.subscribe(() => { saved.textContent = state.status; finish.disabled = !enabled || !state.loaded || submitted; retry.disabled = finish.disabled; });
  parts.at(-1)?.container.append(result, saved, finish, retry, download);
  if (state.importResults) {
    const label = el('label', null, 'Import results for this lesson');
    const input = el('input'); input.type = 'file'; input.accept = '.json,application/json';
    input.addEventListener('change', async () => {
      try {
        const file = input.files?.[0];
        if (!file || file.size > 1048576 || !state.importResults(await file.text())) saved.textContent = 'Results do not match this lesson.';
      } catch { saved.textContent = 'Results could not be read.'; }
    });
    label.append(input); parts.at(-1)?.container.append(label);
  }
  for (const disclosure of document.querySelectorAll('details[data-hint], details[data-solution], details[data-answer]')) {
    const label = disclosure.dataset.hint !== undefined ? 'Hint' : disclosure.dataset.solution !== undefined ? 'Solution' : 'Model answer';
    const activity = disclosure.dataset.hint || disclosure.dataset.for ||
      disclosure.closest('[data-segment]')?.querySelector('h2')?.textContent ||
      disclosure.closest('[data-block]')?.getAttribute('aria-label') || document.querySelector('h1')?.textContent || 'Activity';
    const answer = el('div', 'quiz-answer');
    answer.append(el('h3', null, `${label} — ${activity}`));
    for (const child of disclosure.childNodes) {
      if (child.nodeName === 'SUMMARY') continue;
      const copy = child.cloneNode(true);
      // Copies must not take the authored activity's IDs or become interactive commands.
      for (const node of [copy, ...copy.querySelectorAll?.('*') ?? []]) {
        node.removeAttribute?.('id');
        node.removeAttribute?.('data-command');
      }
      answer.append(copy);
    }
    appendix.append(answer);
  }
  document.body.append(appendix);
  state.subscribe(() => {
    const score = grade(items, state.value.questions);
    result.textContent = score.answered
      ? `Answered: ${score.answered} of ${score.total}. Correct: ${score.correct} of ${score.answered} answered. Skipped: ${score.skipped}`
      : 'No graded answers.';
  });
  return state;
}

export function renderSegments(root, state) {
  const segments = [...root.querySelectorAll('[data-segment]')];
  const links = [...root.querySelectorAll('[data-step-map] a')];
  const statuses = links.map((link) => {
    const status = el('span', 'segment-status');
    link.append(status);
    return status;
  });
  const current = (segment) => {
    if (state.loaded && segment && state.value.position.segment !== segment.id) state.change('position', null, { segment: segment.id });
  };
  const move = (event, link) => {
    const segment = segments.find((node) => `#${node.id}` === link.getAttribute('href'));
    if (!segment || !state.loaded) return;
    event.preventDefault();
    current(segment);
    segment.setAttribute('tabindex', '-1');
    segment.focus({ preventScroll: true });
    segment.scrollIntoView({ block: 'start' });
  };
  for (const link of [...links, ...root.querySelectorAll('[data-next-segment]')]) {
    link.addEventListener('click', (event) => move(event, link));
  }
  for (const link of root.querySelectorAll('[data-skip-example]')) {
    link.addEventListener('click', event => {
      const target = [...root.querySelectorAll('[id]')].find(node => `#${node.id}` === link.getAttribute('href'));
      if (!target || !state.loaded) return;
      event.preventDefault();
      current(target.closest('[data-segment]'));
      target.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'start' });
    });
  }
  for (const segment of segments) {
    segment.addEventListener('focusin', () => current(segment));
    for (const mark of segment.querySelectorAll('input[data-completed]')) {
      const step = mark.closest('[data-step]');
      mark.addEventListener('change', () => state.change('steps', step.id, { completed: mark.checked, by: 'learner' }));
    }
  }
  current(segments.find((segment) => segment.id === state.value.position.segment) ?? segments[0]);
  state.subscribe(() => {
    for (const [index, link] of links.entries()) {
      const segment = segments.find((node) => `#${node.id}` === link.getAttribute('href'));
      if (!segment) continue;
      if (state.value.position.segment === segment.id) link.setAttribute('aria-current', 'step');
      else link.removeAttribute('aria-current');
      const questions = [...segment.querySelectorAll('.quiz-item')].map((node) => state.value.questions[node.id]);
      const steps = [...segment.querySelectorAll('[data-step]')];
      const completed = questions.filter((entry) => entry?.state === 'answered').length + steps.filter((step) => state.value.steps[step.id]?.completed).length;
      const total = questions.length + steps.length;
      statuses[index].textContent = total && completed === total ? 'Completed' : completed ? 'Partly completed' : questions.some((entry) => entry?.state === 'skipped') ? 'Skipped' : 'Not completed';
      for (const step of steps) {
        const mark = step.querySelector('input[data-completed]');
        if (mark) { mark.checked = !!state.value.steps[step.id]?.completed; mark.disabled = !state.loaded; }
      }
    }
  });
  globalThis.addEventListener('scroll', () => {
    // At the page end a short destination may not reach the scroll margin.
    const scroller = root.scrollingElement;
    if (scroller && scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1) {
      const selected = segments.find(segment => segment.id === state.value.position.segment);
      const top = selected?.getBoundingClientRect().top;
      current(top >= 0 && top < scroller.clientHeight ? selected : segments.at(-1));
      return;
    }
    // scrollIntoView stops at scroll-margin-top; allow a pixel for layout rounding.
    current(segments.filter((segment) => segment.getBoundingClientRect().top <= (parseFloat(getComputedStyle(segment).scrollMarginTop) || 0) + 1).at(-1) ?? segments[0]);
  }, { passive: true });
}

// Spec 49 D3: the status line of a lab reply, its final line only when the reader reported done and that line starts
// "lab: " (the server writes it after the script's output has ended, and a script's own line never starts so).
export const LAB_ENDED_EARLY = 'The reply ended before the lab finished.';
export function labStatus(text, done) {
  const last = text.replace(/\n$/, '').split('\n').at(-1);
  return done && last.startsWith('lab: ') ? last : LAB_ENDED_EARLY;
}

// The learner's lines for an action: while it runs, the server's final line when it worked, the line shown then, and
// the start of the line shown otherwise, which ends with the server's reason in brackets.
const LAB_LINES = {
  run: ['Starting the lab.', 'lab: exit 0', 'The lab is running.', 'The lab did not start'],
  reset: ['Resetting the lab.', 'lab: exit 0', 'The lab is removed. Select Run to start a fresh one.', 'The lab was not removed'],
  verify: ['Checking your work.', 'lab: verify pass', 'Your work passed the check.', 'Your work did not pass the check'],
};
// `line` is what labStatus returned. `ok` is false for every line but the action's own success line.
export function labPlain(action, line) {
  const [, pass, good, bad] = LAB_LINES[action];
  if (line === pass) return { text: good, ok: true };
  if (line === LAB_ENDED_EARLY) return { text: line, ok: false };
  return { text: `${bad} (${line.replace(/^lab: (?:verify fail \((.*)\)$)?/, '$1')}).`, ok: false };
}

// Separate complete lines from the partial line at the end, and keep only the newest sign of life.
export function labOutput(pending, chunk) {
  const lines = (pending + chunk).split('\n');
  const rest = lines.pop();
  let append = '', activity = null;
  for (const line of lines) {
    if (/^lab: still running, \d+ s$/.test(line)) activity = line;
    else append += `${line}\n`;
  }
  return { append, activity, pending: rest };
}

// Live lab actions retain separate visible action/result entries, including overlapping Stop replies.
export function renderLab(section) {
  if (!section?.dataset || section.dataset.labLive === undefined || exportKey() !== undefined) return;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin)) return;
  const id = section.dataset.lab;
  const open = { run: false, verify: false, reset: false };
  const bar = el('div', 'lab-buttons');
  const buttons = {};
  const update = () => {
    const any = open.run || open.verify || open.reset;
    buttons.run.disabled = any;
    buttons.reset.disabled = any;
    if (buttons.verify) buttons.verify.disabled = any;
    buttons.stop.disabled = !(open.run || open.verify);
  };
  const act = async (action) => {
    const own = action !== 'stop';
    const entry = el('div', 'lab-entry');
    const named = el('p', 'lab-action', buttons[action].textContent);
    const status = el('p', 'lab-status');
    status.setAttribute('role', 'status');
    const shown = el('pre', 'lab-output');
    const activity = el('p', 'lab-activity');
    entry.append(named, status, shown, activity);
    section.append(entry);
    if (own) {
      open[action] = true;
      status.textContent = LAB_LINES[action][0];
      update();
    }
    let text = '', pending = '', done = false, ok = false;
    try {
      const res = await fetch(`/lab/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lab: id }) });
      ok = res.ok;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) { done = true; break; }
        const s = dec.decode(chunk.value, { stream: true });
        text += s;
        if (ok) {
          const part = labOutput(pending, s);
          pending = part.pending;
          if (part.append) shown.textContent += part.append;
          if (part.activity !== null) {
            activity.textContent = part.activity;
          }
        }
      }
    } catch { /* the reply ended early */ }
    activity.textContent = '';
    if (pending) shown.textContent += pending;
    if (own) {
      open[action] = false;
      update();
    }
    if (!ok && done) status.textContent = 'The lab request failed. Try again.';
    else if (own) {
      const plain = labPlain(action, labStatus(text, done));
      status.textContent = plain.text;
    } else status.textContent = done && ok ? 'Stop requested.' : LAB_ENDED_EARLY;
  };
  for (const [action, label] of [['run', 'Run'], ['stop', 'Stop'], ['reset', 'Reset'], ...(section.dataset.labVerify !== undefined ? [['verify', 'Check my work']] : [])]) {
    const b = el('button', `lab-${action}`, label);
    b.type = 'button';
    b.addEventListener('click', () => act(action));
    buttons[action] = b;
    bar.append(b);
  }
  update();
  section.append(bar);
}

// Format 2 Copy selects only runnable commands, including offline and in disclosures.
// A refused clipboard selects the command, as the terminal page's Copy does.
export function renderCopy(root) {
  const add = (command, place) => {
    const label = `Copy: ${command.textContent.trim().split('\n')[0].slice(0, 60)}`;
    const button = el('button', 'command-copy', 'Copy');
    button.type = 'button';
    button.setAttribute('aria-label', label);
    let timer;
    button.addEventListener('click', async () => {
      clearTimeout(timer);
      try {
        await navigator.clipboard.writeText(command.textContent);
        button.textContent = 'Copied';
        button.setAttribute('aria-label', 'Copied');
        timer = setTimeout(() => {
          button.textContent = 'Copy';
          button.setAttribute('aria-label', label);
        }, COPY_FEEDBACK_MS);
      } catch {
        button.textContent = 'Copy refused';
        button.removeAttribute('aria-label');
        const range = document.createRange();
        range.selectNodeContents(command);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
    });
    place(button);
  };
  for (const code of root.querySelectorAll('code[data-command]')) {
    if (code.getAttribute('data-command') !== '') continue;
    const pre = code.parentElement?.nodeName === 'PRE' ? code.parentElement : null;
    const display = pre ?? code;
    const box = el(pre ? 'div' : 'span', pre ? 'command-box' : 'command-inline');
    display.before(box);
    add(code, button => box.append(display, button));
  }
}

// Adapter for the pinned asciinema player: native marker stops use recording time at every speed.
// A seek is navigation, so it always finishes paused. No playback state is restored on mount.
function replayAdapter(player, source, container, pauses, report) {
  const instance = player.create(source, container, {
    autoPlay: false, loop: false, idleTimeLimit: Infinity,
    markers: pauses.map(pause => [pause.at, pause.action]), pauseOnMarkers: true,
  });
  const pause = () => Promise.resolve(instance.pause()).catch(report);
  instance.addEventListener('seeked', pause);
  instance.addEventListener('error', report);
  return () => Promise.resolve(instance.play()).catch(report);
}

export function mountReplays(root, player) {
  for (const container of root.querySelectorAll('[data-cast]')) {
    let pauses;
    try { pauses = JSON.parse(container.dataset.castPauses); } catch { continue; }
    if (!Array.isArray(pauses) || !pauses.length) continue;
    const actions = el('ol', 'cast-actions');
    for (const pause of pauses) {
      const label = el('li', null, `${pause.at} s: ${pause.action}`);
      label.id = pause.id;
      actions.append(label);
    }
    container.after(actions);
    if (!player) continue;
    const button = el('button', 'cast-continue', 'Continue');
    button.type = 'button';
    const status = el('p', 'cast-status');
    status.setAttribute('role', 'status');
    const report = () => { status.textContent = 'Playback is unavailable. Read the transcript below.'; };
    const source = container.dataset.castText !== undefined ? { data: container.dataset.castText } : container.dataset.cast;
    try { button.addEventListener('click', replayAdapter(player, source, container, pauses, report)); }
    catch { report(); button.disabled = true; }
    container.after(button, status);
  }
}

// Install print views even on a mismatch. Never turn a mismatch into a blank lesson.
export function initializeLesson() {
  const enabled = document.body.dataset.assetBundle === ASSET_BUNDLE &&
    getComputedStyle(document.documentElement).getPropertyValue('--teach-asset-bundle').trim() === ASSET_BUNDLE;
  if (!enabled) {
    const warning = el('p', 'asset-mismatch', 'The lesson assets do not match. Answers and completed marks are not being saved.');
    warning.setAttribute('role', 'alert');
    document.body.prepend(warning);
    for (const control of document.querySelectorAll('button, input, select, textarea')) control.disabled = true;
    // The terminal can inject Run buttons after this script. Capture their activation too.
    const refuse = (event) => {
      if (!event.target.closest('button, input, select, textarea')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener('click', refuse, true);
    document.addEventListener('change', refuse, true);
    document.addEventListener('keydown', refuse, true);
  }
  const parts = [...document.querySelectorAll('script[data-quiz]')].map((script) => ({
    container: script.closest('[data-block]'), items: JSON.parse(script.textContent).items,
  }));
  const definition = document.querySelector('script[data-export-state]');
  const state = enabled && served() ? workspaceLessonState(lessonIdFrom(location.pathname, document.body.dataset.lesson)) :
    enabled && definition ? exportedLessonState(JSON.parse(definition.textContent)) : createLessonState();
  renderQuiz(mergeQuizzes(parts), { state, enabled });
  let disclosures;
  globalThis.addEventListener('beforeprint', () => {
    if (disclosures) return;
    disclosures = [...document.querySelectorAll('details')]
      .filter((node) => node.dataset.hint === undefined && node.dataset.solution === undefined && node.dataset.answer === undefined)
      .map((node) => [node, node.open]);
    for (const [node] of disclosures) node.open = true;
  });
  globalThis.addEventListener('afterprint', () => {
    for (const [node, open] of disclosures ?? []) node.open = open;
    disclosures = undefined;
  });
  if (!enabled) return state;
  renderSegments(document, state);
  const page = document;
  state.ready?.then(() => {
    const segment = [...page.querySelectorAll('[data-segment]')].find(node => node.id === state.value.position.segment);
    if (segment) {
      // Preserve autofocus, a learner's focus while loading, and fragment navigation.
      if ((!page.activeElement || page.activeElement === page.body || page.activeElement === page.documentElement) && !location.hash) {
        segment.setAttribute('tabindex', '-1');
        segment.focus({ preventScroll: true });
      }
      segment.scrollIntoView({ block: 'start' });
    }
  });
  renderNav();
  renderLab(document.querySelector('[data-block="lab"]'));
  renderCopy(document);
  mountReplays(document, globalThis.AsciinemaPlayer);
  return state;
}

if (typeof document !== 'undefined') initializeLesson();
