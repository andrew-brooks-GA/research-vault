// The short lesson format's page script (SHORT-FORMAT.md): steps with Back and Next, a one-page switch,
// Copy buttons, the prediction's choices, an explicit "done" mark, and the course page's progress.
// A page works without it: every step shows as one page and the answer opens by hand.

// The step a page opens on: the number in the address after #, kept inside the page's steps.
export function stepFromHash(hash, count) {
  const wanted = Number.parseInt(String(hash).replace(/^#/, ''), 10);
  return Number.isNaN(wanted) ? 0 : Math.min(count - 1, Math.max(0, wanted - 1));
}

// Storage names hold the folder a course is served from, so two courses in one browser stay apart.
export function storageKey(pathname, name) {
  return `short:${String(pathname).replace(/[^/]*$/, '')}:${name}`;
}

// The small label over each step's heading.
export function whereLabel(kind, index, ideas, handsOn, title) {
  if (kind === 'open') return title;
  if (kind === 'idea') return `${handsOn ? 'Step' : 'Idea'} ${index} of ${ideas}`;
  return kind === 'turn' ? 'Your turn' : 'Done';
}

// The course page's state for each built lesson, in order: done, or the one to start with.
export function courseStates(done) {
  const first = done.indexOf(false);
  return done.map((isDone, index) => (isDone ? 'Done' : index === first ? 'Start here' : ''));
}

// Marks are kept in the browser's storage. A browser that refuses it, at the first write or a later one,
// keeps them for this page view only, and nothing on the page stops working.
function store() {
  const memory = new Map();
  let kept = true;
  return {
    kept: () => kept,
    get(key) {
      if (memory.has(key)) return memory.get(key);
      try { return localStorage.getItem(key); } catch { kept = false; return null; }
    },
    set(key, value) {
      memory.set(key, value);
      try { localStorage.setItem(key, value); } catch { kept = false; }
    },
  };
}

function element(tag, text, className) {
  const made = document.createElement(tag);
  made.textContent = text;
  if (className) made.className = className;
  return made;
}

function lessonPage(saved) {
  const steps = [...document.querySelectorAll('section[data-step]')];
  // With no steps to show one at a time, the page stays whole.
  if (steps.length === 0) return;
  const ideas = steps.filter((step) => step.dataset.step === 'idea');
  const handsOn = document.querySelector('pre.run') !== null;
  for (const step of steps) {
    const heading = step.querySelector('h1');
    heading?.setAttribute('tabindex', '-1');
    step.prepend(element('div', whereLabel(step.dataset.step, ideas.indexOf(step) + 1, ideas.length, handsOn, document.title), 'where'));
  }
  for (const pre of document.querySelectorAll('pre.run')) {
    const block = element('div', '', 'block');
    const copy = element('button', 'Copy');
    copy.type = 'button';
    copy.onclick = () => navigator.clipboard.writeText(pre.textContent).then(() => {
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
    });
    pre.replaceWith(block);
    block.append(pre, copy);
  }
  for (const group of document.querySelectorAll('.choices')) {
    for (const choice of group.querySelectorAll('button')) {
      choice.onclick = () => {
        for (const each of group.querySelectorAll('button')) each.classList.add(each.dataset.ok === '1' ? 'right' : 'wrong');
        choice.setAttribute('aria-pressed', 'true');
        const answer = group.closest('section')?.querySelector('details');
        if (answer) answer.open = true;
      };
    }
  }

  const doneKey = storageKey(location.pathname, `done:${location.pathname.replace(/^.*\//, '')}`);
  const done = element('button', '', 'done');
  done.type = 'button';
  const showDone = () => {
    const isDone = saved.get(doneKey) === '1';
    done.setAttribute('aria-pressed', String(isDone));
    done.textContent = isDone ? 'Marked done' : 'Mark this lesson done';
  };
  done.onclick = () => { saved.set(doneKey, saved.get(doneKey) === '1' ? '' : '1'); showDone(); };
  showDone();
  const last = steps.at(-1);
  last?.insertBefore(done, last.querySelector('.onward'));

  const bar = element('footer', '', 'bar');
  const row = element('div', '');
  const back = element('button', 'Back', 'step');
  const count = element('span', '', 'where step');
  const mode = element('button', '');
  const next = element('button', 'Next', 'step next');
  for (const button of [back, mode, next]) button.type = 'button';
  row.append(back, count, mode, next);
  bar.append(row);
  document.body.append(bar);

  let at = stepFromHash(location.hash, steps.length);
  const show = (focus) => {
    steps.forEach((step, index) => step.classList.toggle('on', index === at));
    back.disabled = at === 0;
    next.disabled = at === steps.length - 1;
    count.textContent = `${at + 1} / ${steps.length}`;
    if (!document.body.classList.contains('steps')) return;
    history.replaceState(null, '', `#${at + 1}`);
    scrollTo(0, 0);
    if (focus) steps[at]?.querySelector('h1')?.focus();
  };
  const move = (by) => {
    const to = at + by;
    if (to < 0 || to >= steps.length || !document.body.classList.contains('steps')) return;
    at = to;
    show(true);
  };
  back.onclick = () => move(-1);
  next.onclick = () => move(1);
  addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowRight') move(1);
    if (event.key === 'ArrowLeft') move(-1);
  });
  const modeKey = 'short:one-page';
  const setMode = (onePage) => {
    document.body.classList.toggle('steps', !onePage);
    mode.textContent = onePage ? 'Step by step' : 'One page';
    saved.set(modeKey, onePage ? '1' : '');
    show(false);
  };
  mode.onclick = () => setMode(document.body.classList.contains('steps'));
  setMode(saved.get(modeKey) === '1');
}

function coursePage(saved, list) {
  const items = [...list.querySelectorAll('li')].filter((item) => item.querySelector('a[href]'));
  const done = items.map((item) => saved.get(storageKey(location.pathname, `done:${item.querySelector('a').getAttribute('href')}`)) === '1');
  courseStates(done).forEach((state, index) => {
    const item = items[index];
    item.classList.toggle('done', state === 'Done');
    const slot = item.querySelector('.state');
    if (!slot) return;
    // The authored label, if the page has one, is kept, so the page can be drawn again.
    slot.dataset.label ??= slot.textContent;
    slot.textContent = state === 'Done' ? state : [state, slot.dataset.label].filter(Boolean).join(' · ');
  });
  const progress = document.getElementById('progress');
  if (progress) {
    saved.set('short:probe', '1');
    progress.textContent = saved.kept() ? `${done.filter(Boolean).length} of ${list.querySelectorAll('li').length} done`
      : 'This browser does not keep your progress between visits.';
  }
}

if (typeof document !== 'undefined') {
  const saved = store();
  const list = document.querySelector('.lessons');
  // pageshow also fires when Back brings the course page out of the browser's cache, with a lesson newly done.
  if (list) addEventListener('pageshow', () => coursePage(store(), list));
  else lessonPage(saved);
}
