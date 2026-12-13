// Evaluated in Chromium by teach render. This module has no Node or package imports.
export async function browserProbe(check) {
  const all = selector => [...document.querySelectorAll(selector)];
  const visible = node => !!node && getComputedStyle(node).display !== 'none' && getComputedStyle(node).visibility !== 'hidden' && !!node.getClientRects().length;
  const wait = async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); };
  const observed = (action, seen, passed) => ({ status: 'observed', action, seen: JSON.stringify(seen), passed });
  const absent = (action, reason) => ({ status: 'not applicable', action, seen: reason });
  const label = node => {
    const parts = [];
    for (let parent = node; parent; parent = parent.parentElement) {
      if (parent.id) { parts.unshift(`#${parent.id}`); break; }
      const index = parent.parentElement ? [...parent.parentElement.children].indexOf(parent) + 1 : 1;
      parts.unshift(`${parent.tagName.toLowerCase()}:nth-child(${index})`);
    }
    return parts.join(' > ');
  };
  const state = () => ({
    answers: all('.quiz-item').map(node => [node.id, node.querySelector('.correct, .wrong')?.textContent ?? '', node.querySelector('.quiz-why')?.textContent ?? '']),
    marks: all('input[data-completed]').map(node => [node.closest('[data-step]')?.id, node.checked]),
    position: document.querySelector('[data-step-map] [aria-current="step"]')?.getAttribute('href') ?? null,
  });
  if (check === 'questions') {
    const items = all('.quiz-item');
    if (!items.length && all('script[data-quiz]').length) return observed('Inspect rendered question controls', 'Authored question data exists but no question controls rendered.', false);
    if (!items.length) return absent('Select each question and inspect feedback immediately and after later selections', 'No questions on this page.');
    const rows = [];
    for (const item of items) {
      item.querySelector('.quiz-option')?.click();
      const why = item.querySelector('.quiz-why');
      rows.push({ question: item.id, result: item.querySelector('.correct, .wrong')?.textContent, explanation: why?.textContent, immediate: visible(why) && !!why?.textContent && visible(item.querySelector('.quiz-q')) });
    }
    await wait();
    const retained = items.every(item => visible(item.querySelector('.quiz-why')) && visible(item.querySelector('.quiz-q')) && visible(item.querySelector('.correct, .wrong')));
    return observed('Select one answer in every question; inspect feedback in the same event turn, then again after all selections', { rows, retained }, rows.every(row => row.immediate && row.result) && retained);
  }
  if (check === 'skip') {
    const item = document.querySelector('.quiz-item');
    if (!item && all('script[data-quiz]').length) return observed('Inspect Skip controls', 'Authored question data exists but no question controls rendered.', false);
    if (!item) return absent('Skip a question and inspect its status', 'No questions on this page.');
    document.querySelector('.quiz-retry')?.click();
    item.querySelector('.quiz-skip')?.click();
    await wait();
    const text = item.querySelector('.quiz-why')?.textContent;
    // Leave answers for the map and reload checks.
    document.querySelector('.quiz-retry')?.click();
    for (const box of all('.quiz-item')) box.querySelector('.quiz-option')?.click();
    return observed('Clear scratch answers, skip the first question and read its status; then answer questions for later checks', { question: item.id, text }, text === 'Skipped');
  }
  if (check === 'keyboard') {
    const marks = all('input[data-completed]');
    if (!marks.length) return absent('Press Space on completed checkboxes', 'No completed checkboxes on this page.');
    return observed('Focus each completed checkbox and press keyboard Space', marks.map(node => ({ step: node.closest('[data-step]')?.id, checked: node.checked })), marks.every(node => node.checked));
  }
  if (check === 'copy') {
    const commands = all('code[data-command=""]');
    if (!commands.length) return absent('Copy each runnable command and read the clipboard', 'No runnable commands on this page.');
    const rows = [];
    for (const command of commands) {
      await navigator.clipboard.writeText('render sentinel');
      command.closest('.command-box, .command-inline')?.querySelector('.command-copy')?.click();
      await wait();
      const clipboard = await navigator.clipboard.readText();
      rows.push({ command: command.id, expected: command.textContent, clipboard, exact: clipboard === command.textContent });
    }
    return observed('Activate each Copy control; compare clipboard bytes with command text alone, excluding expected-output elements', rows, rows.every(row => row.exact));
  }
  if (check === 'map') {
    const links = all('[data-step-map] a');
    if (!links.length) return observed('Inspect step map current and completed state', 'Step map is absent.', false);
    links.at(-1).click(); await wait();
    const rows = links.map(node => ({ target: node.getAttribute('href'), current: node.getAttribute('aria-current'), status: node.querySelector('.segment-status')?.textContent }));
    const segmentsVisible = all('[data-segment]').every(visible);
    return observed('Complete scratch questions and steps, select the final map link and inspect map labels and teaching visibility', { rows, segmentsVisible }, rows.at(-1).current === 'step' && rows.every(row => row.status === 'Completed') && segmentsVisible);
  }
  if (check === 'before-reload') {
    await wait();
    // A successful GET after queued POSTs gives the server a chance to settle writes.
    await fetch(`/lesson-state?lesson=${encodeURIComponent(document.body.dataset.lesson)}`);
    return state();
  }
  if (check === 'reload') {
    await wait();
    const after = state(), before = globalThis.renderBefore;
    return observed('Reload the page with a fresh document; compare answers, marks and current segment with the state saved before reload', { before, after }, JSON.stringify(before) === JSON.stringify(after));
  }
  if (check === 'narrow') {
    const viewport = document.documentElement.clientWidth, body = document.body.scrollWidth;
    return observed('Set viewport width to 360 px and measure body scroll width', { viewport, body }, body <= viewport);
  }
  if (check.startsWith('contrast-')) {
    const RGB_CHANNELS = 3, ALPHA = 3, BLUE = 2;
    const CHANNEL_MAX = 255, LINEAR_LIMIT = 0.04045, LINEAR_DIVISOR = 12.92, OFFSET = 0.055, SCALE = 1.055, EXPONENT = 2.4;
    const RED_WEIGHT = 0.2126, GREEN_WEIGHT = 0.7152, BLUE_WEIGHT = 0.0722, LUMINANCE_OFFSET = 0.05, THRESHOLD = 4.5;
    const rgb = colour => colour.match(/[\d.]+/g)?.map(Number);
    const blend = (front, back) => front.slice(0, RGB_CHANNELS).map((channel, index) => channel * (front[ALPHA] ?? 1) + back[index] * (1 - (front[ALPHA] ?? 1)));
    const luminance = colour => {
      const channels = colour.slice(0, RGB_CHANNELS).map(value => { const scaled = value / CHANNEL_MAX; return scaled <= LINEAR_LIMIT ? scaled / LINEAR_DIVISOR : ((scaled + OFFSET) / SCALE) ** EXPONENT; });
      return channels[0] * RED_WEIGHT + channels[1] * GREEN_WEIGHT + channels[BLUE] * BLUE_WEIGHT;
    };
    const background = node => {
      const chain = []; for (let parent = node; parent; parent = parent.parentElement) chain.unshift(parent);
      let colour = [CHANNEL_MAX, CHANNEL_MAX, CHANNEL_MAX];
      for (const parent of chain) { const style = getComputedStyle(parent); if (style.backgroundImage !== 'none' || Number(style.opacity) !== 1) throw new Error('unsupported compositing'); colour = blend(rgb(style.backgroundColor), colour); }
      return colour;
    };
    const groups = { body: 'body, body *', links: 'a', muted: '.quiz-why, .segment-status, [data-expect], figcaption, small', command: 'code[data-command]', marks: '[data-key-point], [data-key-point] *' };
    const rows = [];
    for (const [group, selector] of Object.entries(groups)) {
      let lowest = null;
      for (const node of all(selector).filter(node => visible(node) && node.textContent.trim() && (group !== 'body' || [...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent.trim())))) {
        const back = background(node), ink = blend(rgb(getComputedStyle(node).color), back);
        const first = luminance(ink), second = luminance(back);
        const ratio = (Math.max(first, second) + LUMINANCE_OFFSET) / (Math.min(first, second) + LUMINANCE_OFFSET);
        if (!lowest || ratio < lowest.ratio) lowest = { element: label(node), ratio, ink, background: back };
      }
      rows.push({ group, ...(lowest ?? { status: 'not applicable', reason: 'No visible text of this kind.' }) });
    }
    return observed(`Read computed foreground and composited solid background colours in ${check.slice('contrast-'.length)} mode; calculate contrast`, rows, rows.every(row => row.ratio === undefined || row.ratio >= THRESHOLD));
  }
  if (check === 'animation') {
    const marks = all('[data-key-point]');
    if (!marks.length) return absent('Inspect animations on key-point marks, descendants and ancestors', 'No key-point marks on this page.');
    const nodes = new Set(marks.flatMap(node => [node, ...node.querySelectorAll('*')]));
    for (const mark of marks) for (let parent = mark.parentElement; parent; parent = parent.parentElement) nodes.add(parent);
    const animated = [...nodes].filter(node => node.getAnimations().length || getComputedStyle(node).animationName !== 'none').map(label);
    return observed('Inspect active animations and computed animation names on marks, descendants and ancestors', { animated }, !animated.length);
  }
  if (check === 'print') {
    dispatchEvent(new Event('beforeprint'));
    const questions = all('.quiz-print'), appendix = document.querySelector('.quiz-appendix');
    const hidden = all('.quiz-item, details[data-hint], details[data-solution], details[data-answer]').every(node => !visible(node));
    const authoredQuestions = all('script[data-quiz]').flatMap(node => JSON.parse(node.textContent).items).length;
    const unmarked = questions.length === authoredQuestions && questions.every(node => visible(node) && !node.querySelector('.correct, .wrong, [aria-checked="true"]'));
    const lastSegment = all('[data-segment]').at(-1);
    const appendixAfter = !!appendix && visible(appendix) && !!lastSegment && !!(lastSegment.compareDocumentPosition(appendix) & Node.DOCUMENT_POSITION_FOLLOWING);
    const background = getComputedStyle(document.body).backgroundColor;
    const disclosures = all('details[data-hint], details[data-solution], details[data-answer]');
    const taskAnswersCopied = disclosures.every(node => {
      const copy = node.cloneNode(true);
      copy.querySelector('summary')?.remove();
      for (const button of copy.querySelectorAll('button.command-copy')) button.remove();
      return appendix?.textContent.includes(copy.textContent.trim());
    });
    const rows = { questions: questions.length, unmarked, hiddenTaskAnswers: hidden, taskAnswersCopied, appendixAfter, background };
    dispatchEvent(new Event('afterprint'));
    return observed('Emulate print media; inspect question options, answer appendix order, task disclosures and page background', rows, unmarked && hidden && taskAnswersCopied && (!(questions.length || disclosures.length) || appendixAfter) && background === 'rgb(255, 255, 255)');
  }
  if (check === 'replay') {
    if (!all('[data-cast]').length) return absent('Inspect replay initial pause and advance through each authored mark', 'No replay on this page.');
    const rows = [], TOLERANCE = 0.15, POLL = 25, MILLIS = 1000, EXTRA = 5000;
    for (const container of all('[data-cast]')) {
      const entry = globalThis.renderReplays?.find(row => row.container === container);
      if (!entry) return observed('Inspect replay initial pause and advance through each mark', 'Replay has no observable player instance.', false);
      const marks = JSON.parse(container.dataset.castPauses);
      const initialPaused = !entry.events.some(row => row.event === 'playing') && entry.player.getCurrentTime() === 0;
      const pauses = [];
      for (const mark of marks) {
        const count = entry.events.length;
        const deadline = performance.now() + Math.max(0, mark.at - entry.player.getCurrentTime()) * MILLIS + EXTRA;
        container.nextElementSibling?.matches('.cast-continue') && container.nextElementSibling.click();
        while (!entry.events.slice(count).some(row => row.event === 'pause') && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, POLL));
        const event = entry.events.slice(count).find(row => row.event === 'pause');
        pauses.push({ mark: mark.id, expected: mark.at, observed: event?.time ?? null, stopped: !!event && Math.abs(event.time - mark.at) <= TOLERANCE });
        if (!event) break;
      }
      rows.push({ replay: label(container), initialPaused, pauses, passed: initialPaused && pauses.length === marks.length && pauses.every(row => row.stopped) });
    }
    return observed('Observe initial playback events, activate Continue and await a real pause event at every authored mark', rows, rows.every(row => row.passed));
  }
  throw new Error('Unknown rendering check');
}


// Observe the existing player's public events without changing its options or playback.
export function installReplayObserver() {
  globalThis.renderReplays = [];
  let installed;
  Object.defineProperty(globalThis, 'AsciinemaPlayer', {
    configurable: true,
    get: () => installed,
    set: value => {
      const create = value.create;
      installed = { ...value, create: (...args) => {
        const player = create.apply(value, args);
        const entry = { container: args[1], player, events: [] };
        for (const event of ['playing', 'pause']) player.addEventListener(event, () => entry.events.push({ event, time: player.getCurrentTime() }));
        globalThis.renderReplays.push(entry);
        return player;
      } };
    },
  });
}

// Installed before lesson scripts: the parser's mutations are delivered before the
// module initializes the widget. This enables UI only, never the server's lab runner.
export function installLabPreview(verified = []) {
  const mark = () => {
    for (const section of document.querySelectorAll('[data-block="lab"]')) {
      section.dataset.labLive = '';
      if (verified.includes(section.dataset.lab)) section.dataset.labVerify = '';
    }
  };
  new MutationObserver(mark).observe(document, { childList: true, subtree: true });
  mark();
}

// Small serializable DOM operation, also exercised against the real widget in a fake DOM.
export function labProbe(index, action, entry) {
  const sections = [...document.querySelectorAll('[data-block="lab"]')];
  if (index === undefined) return sections.map(section => ({ id: section.dataset.lab, verify: section.dataset.labVerify !== undefined }));
  const section = sections[index];
  const buttons = Object.fromEntries(['run', 'stop', 'reset', 'verify'].map(name => [name, section.querySelector(`.lab-${name}`)]));
  if (action) buttons[action]?.click();
  const statuses = [...section.querySelectorAll('.lab-status')];
  const status = statuses[entry ?? statuses.length - 1];
  const visible = node => !!node && getComputedStyle(node).display !== 'none' && getComputedStyle(node).visibility !== 'hidden' && !!node.getClientRects().length;
  return { status: status?.textContent ?? '', visible: visible(status), entry: statuses.length - 1,
    buttons: Object.fromEntries(Object.entries(buttons).filter(([, node]) => node).map(([name, node]) => [name, { disabled: node.disabled, visible: visible(node) }])) };
}

export async function checkLab(page, standIns) {
  const action = 'Click lab controls with fixed stand-in replies; inspect requests, pending and final status and enabled controls (no real lab).';
  const inspect = (index, press, entry) => page.evaluate(`(${labProbe.toString()})(${index === undefined ? '' : `${index}, ${JSON.stringify(press)}, ${JSON.stringify(entry)}`})`);
  const sections = await inspect();
  if (!sections.length) return { status: 'not applicable', action, seen: 'No lab section on this page.' };
  const rows = [], POLL = 10, TIMEOUT = 2000;
  const controls = (state, verify, active) => ['run', 'stop', 'reset', ...(verify ? ['verify'] : [])].every(name => {
    const button = state.buttons[name];
    return button?.visible && button.disabled === (name === 'stop' ? !['run', 'verify'].includes(active) : !!active);
  });
  const requestMatches = (request, name, id) => {
    try { const body = JSON.parse(request.body); return request.path === `/lab/${name}` && request.method === 'POST' && body.lab === id && Object.keys(body).length === 1; }
    catch { return false; }
  };
  const finish = async (index, expected, entry) => {
    const deadline = Date.now() + TIMEOUT;
    let state;
    do {
      state = await inspect(index, undefined, entry);
      if (state.status === expected) break;
      await new Promise(resolve => setTimeout(resolve, POLL));
    } while (Date.now() < deadline);
    return state;
  };
  for (const [index, section] of sections.entries()) {
    const cases = [
      ['run', 'lab: exit 0\n', 'Starting the lab.', 'The lab is running.'],
      ['run', 'lab: exit 1\n', 'Starting the lab.', 'The lab did not start (exit 1).'],
      ['reset', 'lab: exit 0\n', 'Resetting the lab.', 'The lab is removed. Select Run to start a fresh one.'],
      ...(section.verify ? [
        ['verify', 'lab: verify pass\n', 'Checking your work.', 'Your work passed the check.'],
        ['verify', 'lab: verify fail (stand-in failure)\n', 'Checking your work.', 'Your work did not pass the check (stand-in failure).'],
      ] : []),
    ];
    for (const [name, reply, running, final] of cases) {
      const before = await inspect(index);
      await inspect(index, name);
      const request = await standIns.take();
      try {
        const pending = await inspect(index);
        const row = { lab: section.id, action: name, reply, request: request.sent, before, pending };
        let stopPassed = true;
        if (name === 'run' && reply === 'lab: exit 0\n') {
          await inspect(index, 'stop');
          const stop = await standIns.take();
          await stop.reply('lab: stop requested\n');
          const stopped = await finish(index, 'Stop requested.');
          row.stop = { request: stop.sent, final: stopped };
          stopPassed = requestMatches(stop.sent, 'stop', section.id) && stopped.status === 'Stop requested.' && stopped.visible && controls(stopped, section.verify, 'run');
        }
        await request.reply(reply);
        row.final = await finish(index, final, pending.entry);
        row.passed = requestMatches(request.sent, name, section.id) && controls(before, section.verify) && pending.status === running && pending.visible && controls(pending, section.verify, name) && row.final.status === final && row.final.visible && controls(row.final, section.verify) && stopPassed;
        rows.push(row);
      } catch (error) { await request.reply(reply); throw error; }
    }
  }
  return { status: 'observed', action, seen: JSON.stringify(rows), passed: rows.every(row => row.passed) };
}
