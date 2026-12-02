// Plan 2026-11-18 browser terminal D4 and D6: the script of the terminal page teach serve --terminal builds at
// /term/lessons/<lesson id>.html. The lesson is in the page's frame; the terminal, xterm.js on the server's one shell,
// is in its .term-screen element. The browser part imports xterm.js only when `document` exists, so node --test can
// import the pure functions below.

// The largest body POST /term/input takes, in bytes (createServer's TERM_BODY_MAX).
export const INPUT_MAX = 65536;
const INPUT_RETRY_MS = 250;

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

// D6: what a Run button types: the <pre>'s text lines joined by carriage returns, with one at the end.
export const runText = (text) => text.replace(/\n+$/, '').split('\n').join('\r') + '\r';

if (typeof document !== 'undefined') {
  const [{ Terminal }, { FitAddon }] = await Promise.all([import('./xterm.mjs'), import('./addon-fit.mjs')]);
  const post = (route, body) => fetch(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const term = new Terminal({ cursorBlink: true });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const screen = document.querySelector('.term-screen');
  term.open(screen);
  const typeIn = inputQueue((data) => post('/term/input', { data }).then((r) => {
    if (r.status === 503) {
      notReading.hidden = false;
      return 'retry';
    }
    if (r.status === 200) notReading.hidden = true;
    if (r.status === 409) showEnded();
  }));
  term.onData(typeIn);
  // D4 (the review, F7): only the tab that has focus sets the size, when the pane changes size and after each new stream.
  const resize = () => { if (document.hasFocus()) post('/term/resize', { rows: term.rows, cols: term.cols }); };
  term.onResize(resize);
  window.addEventListener('focus', resize); // a page opened without focus has sent no size yet
  new ResizeObserver(() => fit.fit()).observe(screen);

  const ended = document.createElement('p');
  ended.className = 'term-ended';
  ended.hidden = true;
  ended.append('The shell ended. ');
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
  // that is gone, shows the ended line.
  let reading = null, shellEnded = false;
  const showEnded = () => { typeIn.clear(); shellEnded = true; notReading.hidden = true; ended.hidden = false; };
  const open = async () => {
    reading?.abort();
    const ctl = reading = new AbortController();
    shellEnded = false;
    ended.hidden = true;
    notReading.hidden = true;
    term.reset();
    let cut = false;
    try {
      const res = await fetch('/term/stream', { signal: ctl.signal });
      if (!res.ok) return term.write(await res.text()); // a 403: the line says what to open
      resize();
      const reader = res.body.getReader();
      try {
        for (let r = await reader.read(); !r.done; r = await reader.read()) term.write(r.value);
      } catch { cut = true; }
    } catch { /* aborted, or the server is gone */ }
    if (ctl.signal.aborted) return;
    if (cut) {
      await new Promise((r) => setTimeout(r, 250));
      if (!ctl.signal.aborted) open(); // a hidden tab or a newer open aborts ctl meanwhile
      return;
    }
    showEnded();
  };
  again.addEventListener('click', () => { typeIn.clear(); open(); term.focus(); });
  // D4 (the review, F2): a hidden tab holds no stream.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { reading?.abort(); reading = null; } else if (!shellEnded) open();
  });

  // D4 and D6: on each load of the frame, the address bar shows /term plus the frame's path when that is a lesson's
  // (the page route, /term/lessons/<lesson id>.html), and each <pre> of the lesson's step block gets a Run button,
  // once for each document.
  const frame = document.querySelector('iframe');
  const framed = () => {
    const doc = frame.contentDocument;
    if (!doc?.body || doc.body.dataset.termRun) return; // a page of another origin, or one that has its buttons
    doc.body.dataset.termRun = '1';
    const { pathname } = frame.contentWindow.location;
    if (pathname.startsWith('/lessons/')) history.replaceState(null, '', '/term' + pathname);
    // The button sits in the top-right corner of a box around the <pre>, outside the <pre>, so the text it types is the
    // <pre>'s alone. Inline styles: the frame does not load terminal.css. The colours are lesson.css's code colours.
    for (const pre of doc.querySelectorAll('[data-block="step"] pre')) {
      const box = doc.createElement('div');
      box.className = 'term-run-box';
      box.style.cssText = 'position: relative; margin: 0.5rem 0 1rem;';
      pre.before(box);
      box.append(pre);
      pre.style.margin = '0';
      pre.style.paddingRight = '4.5rem';
      pre.style.minHeight = '2.2rem'; // room for the button on a one-line block
      const run = doc.createElement('button');
      run.type = 'button';
      run.className = 'term-run';
      run.textContent = 'Run';
      run.title = 'Type this command into the terminal and run it';
      run.setAttribute('aria-label', 'Run: ' + pre.textContent.trim().split('\n')[0].slice(0, 60));
      run.style.cssText = 'position: absolute; top: 0.45rem; right: 0.5rem; font: inherit; font-size: 0.72rem; line-height: 1.4;' +
        ' padding: 0.1rem 0.6rem; border-radius: 4px; cursor: pointer; color: var(--code-ink); background: transparent;' +
        ' border: 1px solid currentColor; opacity: 0.85; user-select: none;';
      run.addEventListener('click', () => { typeIn(runText(pre.textContent)); term.focus(); });
      box.append(run);
    }
  };
  frame.addEventListener('load', framed);
  // The frame can finish loading before this module has run.
  if (frame.contentDocument?.readyState === 'complete' && frame.contentWindow.location.href !== 'about:blank') framed();
  if (!document.hidden) open();
  term.focus();
}
