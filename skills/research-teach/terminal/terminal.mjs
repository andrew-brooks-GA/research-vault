// Plan 2026-11-18 browser terminal D4 and D6: the script of the terminal page teach serve --terminal builds at
// /term/lessons/<lesson id>.html. The lesson is in the page's frame; the terminal, xterm.js on that lesson's shell,
// is in its .term-screen element. The browser part imports xterm.js only when `document` exists, so node --test can
// import the pure functions below.

// The largest body POST /term/input takes, in bytes (createServer's TERM_BODY_MAX).
export const INPUT_MAX = 65536;
const INPUT_RETRY_MS = 250;
const TARGET_HEADER = 'x-terminal-target';
const COPY_FEEDBACK_MS = 1500;

const encoder = new TextEncoder();
// The longest start of `text` whose body {"data":"..."} is at most `max` bytes, cut between code points.
function firstPart(text, max) {
  let size = JSON.stringify({ data: '' }).length, end = 0;
  for (const ch of text) {
    size += encoder.encode(JSON.stringify(ch)).length - 2;
    if (size > max) break;
    end += ch.length;
  }
  return text.slice(0, end);
}

// D4: send what is typed one request at a time, splitting bodies at `max` bytes. A 'retry' puts the part back at
// the head and cuts a fresh part after one `retryMs` timer. Other results finish the part, including failures,
// since the shell may have taken the bytes. The queue can grow without limit while the shell is not reading.
// clear() drops queued text, cancels the pause and ignores a retry from an outstanding request. New text can
// go as soon as that request settles. The page clears on a 409 or stream end and before its new-shell button
// opens a stream. Reopening a cut stream keeps the queue. If another tab starts a shell before this page sees
// the end, pending input can reach it because the server gives the page no shell identity for its input.
export function inputQueue(send, max = INPUT_MAX, retryMs = INPUT_RETRY_MS) {
  let queued = '', out = false, retryTimer, generation = 0;
  const next = () => {
    if (out || retryTimer !== undefined || !queued) return;
    const part = firstPart(queued, max);
    queued = queued.slice(part.length);
    const sentGeneration = generation;
    out = true;
    new Promise((r) => r(send(part))).catch(() => {}).then((result) => {
      if (result !== 'retry' || sentGeneration !== generation) return;
      queued = part + queued;
      retryTimer = setTimeout(() => { retryTimer = undefined; next(); }, retryMs);
    }).finally(() => { out = false; next(); });
  };
  const typeIn = (text) => { queued += text; next(); };
  typeIn.clear = () => {
    queued = '';
    generation++;
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };
  return typeIn;
}

// Format 1 retains its step pre selection; format 2 never selects expected output or blanks.
export function commandNodes(doc) {
  return doc.body?.dataset.lessonFormat === '2'
    ? [...doc.querySelectorAll('code[data-command]')].filter(node => node.getAttribute('data-command') === '')
    : [...doc.querySelectorAll('[data-block="step"] pre')];
}

// D6: preserve command text, using carriage returns for terminal newlines.
export const runText = (text) => text.replace(/\n+$/, '').split('\n').join('\r') + '\r';

export function parseTarget(header) {
  if (header === 'own') return { kind: 'own', header };
  if (header?.startsWith('lab:') && header.length > 'lab:'.length) {
    try { return { kind: 'lab', id: decodeURIComponent(header.slice('lab:'.length)), header }; }
    catch { /* malformed lab id */ }
  }
  return null;
}

export function buttonKind(target) {
  if (target?.kind === 'own') return 'Copy';
  if (target?.kind === 'lab') return 'Run';
  return null;
}

export function paneLine(target, folder) {
  if (target?.kind === 'own') return `This terminal types into a shell on your own machine, in the folder ${folder}.`;
  if (target?.kind === 'lab') {
    return `This terminal types into the lab ${target.id}, not into your own machine. A command you start there keeps running until the lab stops.`;
  }
  return folder;
}

// Stage C P18: the line under the terminal when its stream is over. `serverGone`: the stream request itself failed, so
// no server answers at this address; a new shell cannot start here, and teach serve prints a new address when it starts.
export const endedLine = (serverGone) => (serverGone
  ? 'The lesson server has stopped. Start it again and open the lesson from the new address it prints.'
  : 'The shell ended. ');

if (typeof document !== 'undefined') {
  const [{ Terminal }, { FitAddon }] = await Promise.all([import('./xterm.mjs'), import('./addon-fit.mjs')]);
  const frame = document.querySelector('iframe');
  const lessonPattern = new RegExp(frame.dataset.lessonPattern);
  const pane = document.querySelector('.term-folder');
  const folder = pane.textContent;
  let lesson = null, target = null, reading = null, shellEnded = false;
  let buttonsReady = false;
  const lessonRoute = (route, id) => `${route}?lesson=${encodeURIComponent(id)}`;
  const post = (route, id, body, headers = {}) => fetch(lessonRoute(route, id), {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const term = new Terminal({ cursorBlink: true });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const screen = document.querySelector('.term-screen');
  term.open(screen);
  const typeIn = inputQueue(async (data) => {
    if (!target) return;
    const current = reading;
    const id = lesson;
    const expected = target.header;
    const r = await post('/term/input', id, { data }, { [TARGET_HEADER]: expected });
    if (r.status === 503) {
      if (current === reading) notReading.hidden = false;
      if (id === lesson && expected === target?.header) return 'retry';
    }
    if (current !== reading) return;
    if (r.status === 200) notReading.hidden = true;
    if (r.status === 409) showEnded();
  });
  term.onData((data) => { if (target) typeIn(data); });
  // D4 (the review, F7): only the tab that has focus sets the size, when the pane changes size and after each new stream.
  const resize = () => { if (lesson && document.hasFocus()) post('/term/resize', lesson, { rows: term.rows, cols: term.cols }); };
  term.onResize(resize);
  window.addEventListener('focus', resize); // a page opened without focus has sent no size yet
  new ResizeObserver(() => fit.fit()).observe(screen);

  const ended = document.createElement('p');
  ended.className = 'term-ended';
  ended.hidden = true;
  const endedText = document.createTextNode(endedLine(false));
  ended.append(endedText);
  const again = document.createElement('button');
  again.type = 'button';
  again.textContent = 'Start a new shell';
  ended.append(again);
  const notReading = document.createElement('p');
  notReading.className = 'term-not-reading';
  notReading.hidden = true;
  notReading.append('The shell is not reading input.');
  screen.after(notReading, ended);

  // Each stream starts with the shell's kept output, so the screen is cleared first. A stream this page closes
  // (`reading.abort()`) ends quietly; one the server cuts while the shell runs (too much unsent) is opened again after
  // 250 ms, so output faster than the page reads does not reconnect in a tight loop; one the server ends, or a server
  // that is gone, shows the ended line: for a server that is gone, the line that says so, without the new-shell button.
  const hideButtons = () => { buttonsReady = false; buttons(); };
  const showEnded = () => { typeIn.clear(); hideButtons(); shellEnded = true; notReading.hidden = true; ended.hidden = false; };
  const showGone = () => { showEnded(); endedText.data = endedLine(true); again.hidden = true; };
  const open = async () => {
    if (!lesson || document.hidden) return;
    reading?.abort();
    const ctl = reading = new AbortController();
    hideButtons();
    shellEnded = false;
    ended.hidden = true;
    endedText.data = endedLine(false);
    again.hidden = false;
    notReading.hidden = true;
    term.reset();
    let cut = false;
    try {
      // A request that fails before any reply, and that this page did not abort: no server is at this address.
      const res = await fetch(lessonRoute('/term/stream', lesson), { signal: ctl.signal }).catch(() => null);
      if (ctl.signal.aborted) return;
      if (!res) { showGone(); return; }
      showTarget(res.ok ? parseTarget(res.headers.get(TARGET_HEADER)) : null);
      if (!res.ok) {
        const text = await res.text();
        if (!ctl.signal.aborted) term.write(text);
        return;
      }
      resize();
      const reader = res.body.getReader();
      let streaming = true;
      // A refused start also answers 200 with a target. Empty input checks for a running shell without typing into it.
      if (target) {
        post('/term/input', lesson, { data: '' }, { [TARGET_HEADER]: target.header }).then((reply) => {
          if (!streaming || ctl.signal.aborted || shellEnded || (reply.status !== 200 && reply.status !== 503)) return;
          buttonsReady = true;
          buttons();
        }).catch(() => {});
      }
      try {
        for (let r = await reader.read(); !r.done && !ctl.signal.aborted; r = await reader.read()) term.write(r.value);
      } catch { cut = true; }
      finally { streaming = false; }
    } catch { /* aborted, or the reply broke off */ }
    if (ctl.signal.aborted) return;
    if (cut) {
      hideButtons();
      await new Promise((r) => setTimeout(r, 250));
      if (!ctl.signal.aborted) open(); // a hidden tab or a newer open aborts ctl meanwhile
      return;
    }
    showEnded();
  };
  again.addEventListener('click', () => { typeIn.clear(); open(); term.focus(); });
  // D4 (the review, F2): a hidden tab holds no stream.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { reading?.abort(); reading = null; hideButtons(); } else if (!shellEnded) open();
  });

  const frameLesson = () => {
    if (!frame.contentDocument?.body) return null;
    const id = /^\/lessons\/([^/]+)\.html$/.exec(frame.contentWindow.location.pathname)?.[1];
    return id && lessonPattern.test(id) ? id : null;
  };
  const buttons = () => {
    const doc = frame.contentDocument;
    if (!doc) return;
    for (const button of doc.querySelectorAll('.term-run-box > .term-run')) button.remove();
    if (!buttonsReady || !lesson || frameLesson() !== lesson) return;
    const kind = buttonKind(target);
    if (!kind) return;
    // The button sits outside the selected command; a block command keeps its pre wrapper. Inline styles: the frame does not load terminal.css. The colours are lesson.css's code colours.
    for (const pre of commandNodes(doc)) {
      const display = pre.parentElement?.nodeName === 'PRE' ? pre.parentElement : pre;
      let box = display.parentElement;
      if (!box.classList.contains('term-run-box')) {
        box = doc.createElement(display.nodeName === 'CODE' ? 'span' : 'div');
        box.className = 'term-run-box';
        box.style.cssText = 'position: relative; margin: 0.5rem 0 1rem;';
        display.before(box);
        box.append(display);
        display.style.margin = '0';
        display.style.paddingRight = '4.5rem';
        display.style.minHeight = '2.2rem'; // room for the button on a one-line block
      }
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'term-run';
      button.textContent = kind;
      button.title = kind === 'Run' ? 'Type this command into the terminal and run it' : 'Copy this command to the clipboard';
      const label = kind + ': ' + pre.textContent.trim().split('\n')[0].slice(0, 60);
      button.setAttribute('aria-label', label);
      button.style.cssText = 'position: absolute; top: 0.45rem; right: 0.5rem; font: inherit; font-size: 0.72rem; line-height: 1.4;' +
        ' padding: 0.1rem 0.6rem; border-radius: 4px; cursor: pointer; color: var(--code-ink); background: transparent;' +
        ' border: 1px solid currentColor; opacity: 0.85; user-select: none;';
      let copyTimer;
      button.addEventListener('click', async () => {
        if (kind === 'Run') {
          typeIn(runText(pre.textContent));
          term.focus();
          return;
        }
        try {
          await frame.contentWindow.navigator.clipboard.writeText(pre.textContent);
          clearTimeout(copyTimer);
          button.textContent = 'Copied';
          button.setAttribute('aria-label', 'Copied');
          copyTimer = setTimeout(() => {
            button.textContent = kind;
            button.setAttribute('aria-label', label);
          }, COPY_FEEDBACK_MS);
        } catch {
          clearTimeout(copyTimer);
          button.textContent = 'Copy refused';
          button.removeAttribute('aria-label');
          const range = doc.createRange();
          range.selectNodeContents(pre);
          const selection = doc.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        }
      });
      box.append(button);
    }
  };
  const showTarget = (nextTarget) => {
    if (target?.header !== nextTarget?.header) typeIn.clear();
    target = nextTarget;
    pane.textContent = paneLine(target, folder);
  };
  const framed = () => {
    const id = frameLesson();
    if (!id) return;
    history.replaceState(null, '', `/term/lessons/${id}.html`);
    if (id === lesson) { buttons(); return; }
    typeIn.clear();
    reading?.abort();
    reading = null;
    lesson = id;
    shellEnded = false;
    ended.hidden = true;
    notReading.hidden = true;
    showTarget(null);
    open();
  };
  frame.addEventListener('load', framed);
  // The frame can finish loading before this module has run.
  if (frame.contentDocument?.readyState === 'complete' && frame.contentWindow.location.href !== 'about:blank') framed();
  term.focus();
}
