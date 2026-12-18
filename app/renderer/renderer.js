'use strict';
// renderer.js - sidebar sessions, settings modal, transcript, approvals.
// No framework, no deps.

const t = (key, fallback) => (window.MuseI18n ? window.MuseI18n.t(key, fallback) : (fallback !== undefined ? fallback : key));
const $ = (id) => document.getElementById(id);
const transcript = $('transcript');
const input = $('input');
const sendBtn = $('send');
const approvalBox = $('approval');
const composer = $('composer');

let busy = false;
let turnErrorsDisplayed = new Set();
let currentApproval = null;
let settingsOpen = false;
let loadingSession = false;
let switchingModel = false;
let modelRevision = 0;
let restoredEvents = [];
let activeSessionId = null;
let crumbTitle = 'New session';   // declared: assigned in strict mode at 5 places (load/new/reset paths)
let sessionCache = [];
let activeProjectId = null;
let projectCache = [];
let projectHomeVisible = false;
let showArchivedProjects = false;
// Projects a user opened in the rail but did not switch the workspace to.
const expandedProjects = new Set();
let projectEditorId = null;
let transcriptMessages = [];
let designUI = null;
const prefs = { compact: false, tools: true, enter: true };
let dialogReturnFocus = null;
// Known model and connection failures get one plain sentence and the button
// that fixes them, instead of the raw provider error.
function errorHelp(error) {
  const text = String(error || '');
  const llm = (statusCache && statusCache.llm) || {};
  const local = /127\.0\.0\.1|localhost|\[::1\]/i.test(text + ' ' + (llm.base_url || ''));
  if (/LLM HTTP 429|too many requests|rate.?limit/i.test(text)) return { message: 'The selected model provider reached its request limit (HTTP 429). Wait briefly or switch models, then try again.', actions: ['retry', 'model'] };
  if (/LENGTH_NO_OUTPUT|used its entire \d+-token response limit|returned no text after using its \d+-token response limit/i.test(text)) return { message: 'The model used its response limit without returning an answer. Try a non-reasoning model or increase llm.max_tokens in config.toml if your provider supports it.', actions: ['model'] };
  if (/ant auth login/.test(text)) return { message: 'Muse has no Claude sign-in. Run "ant auth login" in a terminal, or add a Claude API key in Settings.', actions: ['settings'] };
  if (/No API key|LLM HTTP 40[13]\b|invalid.{0,24}api.?key|incorrect api key|unauthori[sz]ed/i.test(text)) return { message: local ? 'The model server on this computer refused the request. Check its settings, then try again.' : 'The model provider did not accept your API key. Add or check the key in Settings.', actions: ['settings'] };
  if (/LLM HTTP 404\b|model.{0,40}(not found|does not exist|is not available)/i.test(text)) return { message: `The provider could not find the model "${llm.model || 'selected'}". Pick another model.`, actions: ['model'] };
  if (/context.{0,24}(length|window)|maximum context|prompt is too long|too many tokens/i.test(text)) return { message: 'This conversation is now too long for the model. Start a new session, or pick a model that reads more at once.', actions: ['new', 'model'] };
  if (/stream was cut off/i.test(text)) return { message: 'The reply was cut off before it finished. Try again.', actions: ['retry'] };
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|fetch failed|network error|LLM timeout/i.test(text)) return local
    ? { message: 'Muse could not reach the model on this computer. Start Ollama or LM Studio, then try again.', actions: ['retry', 'settings'] }
    : { message: 'Muse could not reach the model provider. Check your internet connection, then try again.', actions: ['retry', 'settings'] };
  return null;
}
function userFacingAgentError(error) {
  const help = errorHelp(error);
  return help ? help.message : String(error || 'Unknown error');
}
const ERROR_ACTIONS = {
  retry: ['Try again', () => { if (lastSentText && !busy && !loadingSession && !currentApproval) void submit(lastSentText); }],
  model: ['Choose another model', () => { const b = $('chat-model-trigger'); if (b && !b.disabled) b.click(); else void openSettings(); }],
  settings: ['Open model settings', () => { void openSettings(); }],
  new: ['New session', () => { $('btn-new')?.click(); }],
};
function addErrorNote(error) {
  const help = errorHelp(error);
  const note = addSysNote(help ? help.message : String(error || 'Unknown error'), true);
  if (!help || !note) return note;
  const row = document.createElement('span'); row.className = 'sysnote-actions';
  for (const key of help.actions) {
    const [label, run] = ERROR_ACTIONS[key] || [];
    if (!label || (key === 'retry' && !lastSentText)) continue;
    const b = document.createElement('button'); b.type = 'button'; b.className = 'sysnote-btn'; b.textContent = label;
    b.addEventListener('click', () => { try { run(); } catch { /* the note stays readable */ } });
    row.append(b);
  }
  if (row.children.length) {
    const msg = document.createElement('span'); msg.className = 'sysnote-text'; msg.textContent = help.message;
    note.textContent = '';
    note.append(msg, row);
  }
  return note;
}
function reportError(e) { addErrorNote(String(e && e.message || e)); }
function guarded(fn) { return (...args) => Promise.resolve().then(() => fn(...args)).catch(reportError); }
/* Entrance reveal for new transcript children. WAAPI when available, class
   fallback otherwise; skipped under prefers-reduced-motion and in test DOMs. */
const REDUCED_MOTION = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
function reveal(el, fromY) {
  if (!el || REDUCED_MOTION) return el;
  el.classList.add('reveal');
  if (typeof el.animate === 'function') {
    try { el.animate([{ opacity: 0, transform: `translateY(${fromY || 16}px) scale(.985)` }, { opacity: 1, transform: 'translateY(0) scale(1)' }], { duration: 380, easing: 'cubic-bezier(.16,1,.3,1)' }); }
    catch { /* older engine: class fallback only */ }
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => el.classList.add('reveal-in'));
  else el.classList.add('reveal-in');
  return el;
}
let chatSnapshot = null;
// Pages and Boards are full-page views; they borrow the transcript area. Keep
// the conversation aside instead of destroying it, so Chat brings it back.
function stashChat() {
  if (chatSnapshot) return;
  if (!transcript.childNodes.length) return;
  chatSnapshot = document.createDocumentFragment();
  while (transcript.firstChild) chatSnapshot.append(transcript.firstChild);
}
function restoreChat() {
  if (!chatSnapshot) { renderEmpty(); return; }
  transcript.replaceChildren();
  while (chatSnapshot.firstChild) transcript.append(chatSnapshot.firstChild);
  chatSnapshot = null;
}
function resetTranscript() { closeStepGroup(); showThinking(false); clearStreamingMessage(); subagentUI?.reset(); openCards.clear(); transcript.replaceChildren(); transcriptMessages = []; chatSnapshot = null; pagesViewVisible = false; dashboardsViewVisible = false; projectsViewVisible = false; renderEmpty(); }
function renderEmpty() {
  if (projectHomeVisible && activeProjectId) { renderProjectHome(); return; }
  if (transcript.children.length) return;
  const box = document.createElement('section'); box.id = 'empty';
  const hero = buildHeroEmblem();
  attachSparkReplay(hero, false);
  hero.classList.add('hero-home');
  const title = document.createElement('h1'); title.id = 'empty-title'; title.textContent = 'What should we work on?'; title.style.whiteSpace = 'pre-line';
  const text = document.createElement('p'); text.className = 'empty-lead'; text.textContent = 'Ask a question, or choose a folder and give Muse a task. You can undo any change it makes.';
  const head = document.createElement('div'); head.className = 'empty-head'; head.append(hero, title);
  const ideas = document.createElement('div'); ideas.className = 'home-ideas';
  const ideasLabel = document.createElement('p'); ideasLabel.className = 'home-ideas-label'; ideasLabel.textContent = 'Try one of these';
  ideas.append(ideasLabel);
  for (const [icon, label, task, hint] of [
    ['M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2.5h7A1.5 1.5 0 0 1 19 10v7a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 3 17z', 'Explain this project', 'Look through this folder and explain what the project does, how it is organised and how to run it.', 'Needs a folder'],
    ['M9 12l2 2 4-4M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'Fix failing tests', 'Run the tests. If any fail, find out why and fix them, then run them again.', 'Runs the tests, then edits'],
    ['M5 12h14M13 6l6 6-6 6', 'Review my changes', 'Look at my uncommitted changes and point out bugs, risky parts and anything missing.', 'Reads only'],
    ['M4 6h16M4 12h16M4 18h10', 'Plan a feature', 'Help me plan a new feature: ask me what it should do, then write a short step-by-step plan.', 'Asks you first']
  ]) {
    const row = document.createElement('button'); row.className = 'home-idea';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', icon); svg.append(p);
    const strong = document.createElement('strong'); strong.textContent = label;
    const small = document.createElement('span'); small.textContent = hint;
    const go = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    go.setAttribute('viewBox', '0 0 24 24'); go.setAttribute('aria-hidden', 'true'); go.setAttribute('class', 'go');
    const gp = document.createElementNS('http://www.w3.org/2000/svg', 'path'); gp.setAttribute('d', 'M5 12h14M13 6l6 6-6 6'); go.append(gp);
    const words = document.createElement('span'); words.className = 'home-idea-words'; words.append(strong, small);
    row.append(svg, words, go);
    row.addEventListener('click', () => {
      if (busy || loadingSession) return;
      input.value = task; autosize(); input.focus();
      // A task about "this project" needs a folder: offer the picker first.
      if (hint !== 'Asks you first' && $('btn-project').textContent === 'Attach folder') void pickProject();
    }); ideas.append(row);
  }
  const setup = document.createElement('section'); setup.className = 'setup-card'; setup.hidden = true;
  setup.setAttribute('aria-labelledby', 'setup-title');
  box.append(head, text, ideas, setup); transcript.append(box);
  void fillSetupCard(setup);
}

// First-run checklist on the empty screen: connect a model, learn the
// user's style, choose a folder. It reads live state each time, so a step
// ticks itself off however it was done, and the card goes away once all
// three are done or the user hides it.
async function fillSetupCard(setup) {
  const api = window.muse || {};
  if (!api.setupState) return;
  let state, settings, voice, project;
  try {
    [state, settings, voice, project] = await Promise.all([
      api.setupState(), api.getSettings(),
      api.voiceStatus ? api.voiceStatus().catch(() => null) : null,
      api.getProjectScope ? api.getProjectScope().catch(() => null) : null,
    ]);
  } catch { return; }
  if (!setup.isConnected || (state && state.dismissed)) return;
  const loopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(String(settings && settings.base_url || ''));
  const steps = [
    !!(settings && (settings.has_key || loopback)),
    !!(voice && voice.calibrated),
    !!(project && project.project),
  ];
  if (steps.every(Boolean)) { setup.hidden = true; setup.replaceChildren(); return; }
  const refill = () => { void fillSetupCard(setup); };

  const header = document.createElement('div'); header.className = 'setup-head';
  const title = document.createElement('h2'); title.id = 'setup-title'; title.textContent = 'Get set up';
  const count = document.createElement('span'); count.className = 'setup-count';
  count.textContent = `${steps.filter(Boolean).length} of 3 done`;
  const hide = document.createElement('button'); hide.type = 'button'; hide.className = 'setup-hide'; hide.textContent = 'Hide';
  hide.addEventListener('click', guarded(async () => { await api.setupDismiss(); setup.remove(); }));
  header.append(title, count, hide);
  const list = document.createElement('ol'); list.className = 'setup-steps';
  const pending = [];   // rows built off-DOM, swapped in at once so nothing flickers

  const row = (done, name, detail) => {
    const li = document.createElement('li'); li.className = 'setup-step' + (done ? ' is-done' : '');
    const mark = document.createElement('span'); mark.className = 'setup-mark'; mark.setAttribute('aria-hidden', 'true');
    const words = document.createElement('div'); words.className = 'setup-words';
    const strong = document.createElement('strong');
    const status = document.createElement('span'); status.className = 'sr-only'; status.textContent = done ? 'Done: ' : 'To do: ';
    strong.append(status, name);
    const p = document.createElement('p'); p.textContent = detail;
    words.append(strong, p);
    const actions = document.createElement('div'); actions.className = 'setup-actions';
    li.append(mark, words, actions); pending.push(li);
    return { p, actions };
  };
  const button = (label, onClick, primary) => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
    b.className = primary ? 'setup-btn primary' : 'setup-btn';
    b.addEventListener('click', guarded(async () => {
      if (b.getAttribute('aria-busy') === 'true') return;
      b.setAttribute('aria-busy', 'true'); b.disabled = true;
      try { await onClick(); } finally { b.removeAttribute('aria-busy'); b.disabled = false; }
    }));
    return b;
  };

  // 1. A model to chat with. A server already running here needs no key.
  if (steps[0]) {
    row(true, 'Connect a model', `Chatting with ${settings.model || 'your model'}.`);
  } else {
    const r = row(false, 'Connect a model', '');
    const found = api.detectLocalModels ? await api.detectLocalModels().catch(() => []) : [];
    if (!setup.isConnected) return;
    if (found.length) {
      const server = found[0];
      const n = server.models.length;
      r.p.textContent = `${server.label} is running on this computer with ${n} model${n === 1 ? '' : 's'}. It needs no key, and your chats stay on this computer.`;
      const label = document.createElement('label'); label.className = 'sr-only'; label.htmlFor = 'setup-model'; label.textContent = `Model from ${server.label}`;
      const pick = document.createElement('select'); pick.id = 'setup-model'; pick.className = 'setup-select';
      for (const id of server.models) { const o = document.createElement('option'); o.value = id; o.textContent = id; pick.append(o); }
      r.actions.append(label, pick, button('Use this model', async () => {
        const res = await api.saveSettings({ base_url: server.base_url, model: pick.value, visible_models: server.models });
        if (!res || !res.ok) { addSysNote(`could not connect to ${server.label}: ${res && res.error || 'unknown error'}`, true); return; }
        addSysNote(`connected to ${server.label}: chatting with ${pick.value} on this computer`);
        modelRevision++; await refreshStatus();
        refill();
      }, true));
    } else {
      const free = api.freeProviders ? await api.freeProviders().catch(() => []) : [];
      if (!setup.isConnected) return;
      if (free.length) {
        r.p.textContent = 'Start free with an online service: get a free key from its site, then paste it in Settings. Or start Ollama or LM Studio to run a model on this computer.';
        const label = document.createElement('label'); label.className = 'sr-only'; label.htmlFor = 'setup-free'; label.textContent = 'Free online service';
        const pick = document.createElement('select'); pick.id = 'setup-free'; pick.className = 'setup-select';
        for (const p of free) { const o = document.createElement('option'); o.value = p.id; o.textContent = p.label; pick.append(o); }
        const chosen = () => free.find(p => p.id === pick.value) || free[0];
        r.actions.append(label, pick,
          button('Get a free key', async () => { window.open(chosen().key_url, '_blank', 'noopener'); }),
          button('Paste my key', async () => { await openSettings(); chooseFreeProvider(chosen()); }, true),
          button('Check again', async () => refill()));
      } else {
        r.p.textContent = 'Add an API key from any OpenAI-compatible provider, or start Ollama or LM Studio to run a model on this computer for free.';
        r.actions.append(button('Add a key', async () => { await openSettings(); }, true), button('Check again', async () => refill()));
      }
    }
  }

  // 2. Learn the answer style from chats already on this computer.
  if (steps[1]) {
    row(true, 'Learn my style', `Learned from ${Number(voice.messages || 0).toLocaleString()} messages in your local AI chats.`);
  } else {
    const r = row(false, 'Learn my style', 'Reads the AI chats already on this computer, such as Claude Code, Codex and ChatGPT, and learns which answers you kept. Only rules are saved, never your messages.');
    r.actions.append(button('Learn my style', async () => { await learnMyStyle(); refill(); }, steps[0]));
  }

  // 3. A folder to work in.
  if (steps[2]) {
    row(true, 'Choose a folder', `Working in ${project.project}.`);
  } else {
    const r = row(false, 'Choose a folder', 'Muse reads inside this folder without asking, and asks before it changes anything.');
    r.actions.append(button('Choose a folder', async () => { await pickProject(); refill(); }));
  }
  if (!setup.isConnected) return;
  list.append(...pending);
  setup.replaceChildren(header, list);
  setup.hidden = false;
}

// Mini spark mark: the agent's logo chip (sidebar brand + message pip).
// Reuses the hero emblem geometry at small scale; colors via CSS vars so
// themes restyle. Pure geometry — no text, safe anywhere.
function mkSparkSvg(size = 16) {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 32 32');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  const mk = (tag, attrs) => {
    const el = document.createElementNS(svgNS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  // 8 rays around center (16,16): long at 0/90/180/270, short diagonals
  for (let k = 0; k < 8; k++) {
    const long = k % 2 === 0;
    const lime = k === 0;
    const len = long ? 9.5 : 5.5;
    const halfW = long ? 1.7 : 1.25;
    const a = Math.PI * 2 * k / 8 - Math.PI / 2;
    const tipX = 16 + len * Math.cos(a), tipY = 16 + len * Math.sin(a);
    // base two points perpendicular to ray direction
    const px = Math.cos(a + Math.PI / 2), py = Math.sin(a + Math.PI / 2);
    const baseC = 3.2;   // distance from center where ray starts
    const bx1 = 16 + baseC * Math.cos(a) + halfW * px, by1 = 16 + baseC * Math.sin(a) + halfW * py;
    const bx2 = 16 + baseC * Math.cos(a) - halfW * px, by2 = 16 + baseC * Math.sin(a) - halfW * py;
    const path = mk('path', {
      d: `M${bx1.toFixed(2)} ${by1.toFixed(2)} L${tipX.toFixed(2)} ${tipY.toFixed(2)} L${bx2.toFixed(2)} ${by2.toFixed(2)} Z`,
    });
    path.setAttribute('fill', lime ? 'currentColor' : 'currentColor');
    if (lime) path.setAttribute('data-lime', '1');
    svg.append(path);
  }
  const center = mk('circle', { cx: 16, cy: 16, r: 1.9 });
  center.setAttribute('data-lime', '1');
  svg.append(center);
  return svg;
}

// Hover replay (OpenDesign-style vanish/reappear): wrapper gets .replaying
// (fades + freezes child animations), then .reborn (children restart entrance).
// Guarded so it can't double-trigger while a replay is running.
const _replaying = new WeakSet();
function attachSparkReplay(holderEl, small) {
  if (!holderEl) return;
  holderEl.classList.add('spark-holder');
  if (small) holderEl.classList.add('sm');
  holderEl.addEventListener('mouseenter', () => {
    if (_replaying.has(holderEl)) return;
    _replaying.add(holderEl);
    holderEl.classList.remove('reborn');
    holderEl.classList.add('replaying');
    const t1 = setTimeout(() => {
      holderEl.classList.remove('replaying');
      holderEl.classList.add('reborn');
      const t2 = setTimeout(() => {
        holderEl.classList.remove('reborn');
        _replaying.delete(holderEl);
      }, small ? 400 : 1600);
      holderEl._replayT2 = t2;
    }, small ? 180 : 240);
    holderEl._replayT1 = t1;
  });
  holderEl.addEventListener('mouseleave', () => {
    // early exit: snap to final state, allow next replay
    clearTimeout(holderEl._replayT1); clearTimeout(holderEl._replayT2);
    holderEl.classList.remove('replaying', 'reborn');
    _replaying.delete(holderEl);
  });
}

// Hero emblem: charcoal ring, white disc, 8-ray spark mark with lime accents.
// Colors come from CSS vars (--hero-ink/disc/lime) so themes restyle it.
function buildHeroEmblem() {
  const wrap = document.createElement('div');
  wrap.className = 'hero';
  const glow = document.createElement('div');
  glow.className = 'edge-glow';
  glow.append(document.createElement('b'));
  wrap.append(glow);
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 440 440');
  svg.setAttribute('aria-hidden', 'true');

  const defs = document.createElementNS(svgNS, 'defs');
  const filter = document.createElementNS(svgNS, 'filter');
  filter.setAttribute('id', 'heroGlow');
  filter.setAttribute('x', '-60%'); filter.setAttribute('y', '-60%');
  filter.setAttribute('width', '220%'); filter.setAttribute('height', '220%');
  const blur = document.createElementNS(svgNS, 'feGaussianBlur');
  blur.setAttribute('in', 'SourceGraphic'); blur.setAttribute('stdDeviation', '4.2');
  blur.setAttribute('result', 'b');
  const merge = document.createElementNS(svgNS, 'feMerge');
  for (const node of ['b', 'b', 'SourceGraphic']) {
    const mn = document.createElementNS(svgNS, 'feMergeNode');
    mn.setAttribute('in', node);
    merge.append(mn);
  }
  filter.append(blur, merge);
  defs.append(filter);
  svg.append(defs);

  const mk = (tag, attrs) => {
    const el = document.createElementNS(svgNS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };

  // disc + ring
  svg.append(mk('circle', { class: 'disc', cx: '220', cy: '220', r: '158' }));
  svg.append(mk('circle', { class: 'ring', cx: '220', cy: '220', r: '158', fill: 'none', 'stroke-width': '13', pathLength: '1000', 'stroke-dasharray': '1000', 'stroke-dashoffset': '0' }));

  // micro-orbit
  const orbit = document.createElementNS(svgNS, 'g');
  orbit.setAttribute('class', 'orbit');
  const orbRing = mk('circle', { cx: '220', cy: '220', r: '137', fill: 'none', 'stroke-width': '1.2', 'stroke-dasharray': '1.5 6', 'stroke-opacity': '.22' });
  orbRing.setAttribute('class', 'charfill');
  orbRing.setAttribute('stroke', 'var(--hero-ink)');
  orbit.append(orbRing);
  for (const [cx, cy, op] of [['325.1', '131.9', '.35'], ['85.5', '251.4', '.3']]) {
    const c = mk('circle', { cx, cy, r: '2.6', 'fill-opacity': op });
    c.setAttribute('class', 'charfill');
    orbit.append(c);
  }
  const limeNode = document.createElementNS(svgNS, 'g');
  limeNode.setAttribute('class', 'glowme');
  const ln = mk('circle', { cx: '153.9', cy: '95.2', r: '3.2' });
  ln.setAttribute('class', 'limefill');
  limeNode.append(ln);
  orbit.append(limeNode);
  svg.append(orbit);

  // spark: 8 tapered rays (long cardinal w/ tip nodes, short diagonal), top ray lime
  const spark = document.createElementNS(svgNS, 'g');
  spark.setAttribute('class', 'spark');
  const rayLong = 'M212 186 L220 96 L228 186 Z';
  const rayShort = 'M213.8 187.4 L220 124 L226.2 187.4 Z';
  const mkRay = (d, rotate, cls, tipNode, lime) => {
    const g = document.createElementNS(svgNS, 'g');
    g.setAttribute('class', 'ray');
    let body;
    if (lime) {
      const lg = document.createElementNS(svgNS, 'g');
      lg.setAttribute('class', 'glowme');
      const path = mk('path', { d });
      path.setAttribute('class', 'limefill');
      lg.append(path);
      if (tipNode) {
        const c = mk('circle', { cx: '220', cy: '96', r: '4.6' });
        c.setAttribute('class', 'limefill');
        lg.append(c);
      }
      body = lg;
    } else {
      const path = mk('path', { d });
      path.setAttribute('class', 'charfill');
      if (tipNode) {
        const c = mk('circle', { cx: '220', cy: '96', r: '4.6' });
        c.setAttribute('class', 'charfill');
        const holder = document.createElementNS(svgNS, 'g');
        holder.append(path, c);
        body = holder;
      } else body = path;
    }
    if (rotate) body.setAttribute('transform', `rotate(${rotate} 220 220)`);
    g.append(body);
    return g;
  };
  spark.append(mkRay(rayLong, 0, null, true, true));        // top: lime
  spark.append(mkRay(rayShort, 45, null, false, false));
  spark.append(mkRay(rayLong, 90, null, true, false));
  spark.append(mkRay(rayShort, 135, null, false, false));
  spark.append(mkRay(rayLong, 180, null, true, false));
  spark.append(mkRay(rayShort, 225, null, false, false));
  spark.append(mkRay(rayLong, 270, null, true, false));
  spark.append(mkRay(rayShort, 315, null, false, false));
  const center = document.createElementNS(svgNS, 'g');
  center.setAttribute('class', 'glowme');
  const cd = mk('circle', { cx: '220', cy: '220', r: '8.5' });
  cd.setAttribute('class', 'limefill center-dot');
  center.append(cd);
  spark.append(center);
  svg.append(spark);
  wrap.append(svg);
  // heat layer: heatmap-style glow tracing the spark silhouette (see shaders)
  const heat = document.createElement('canvas');
  heat.className = 'heat-layer';
  heat.setAttribute('aria-hidden', 'true');
  wrap.append(heat);
  if (typeof window.__museHeatAttach === 'function') window.__museHeatAttach(heat);
  return wrap;
}

/* ---------- transcript rendering ---------- */

function scrollDown(force = false) {
  const main = $('mainlog');
  // Auto-follow only when the user is near the bottom; if they scrolled up
  // to read, never yank them back mid-stream.
  const nearBottom = main.scrollHeight - main.scrollTop - main.clientHeight < 140;
  if (force || nearBottom) main.scrollTop = main.scrollHeight;
}

function clearEmpty() {
  projectHomeVisible = false;
  dashboardsViewVisible = false;
  pagesViewVisible = false;
  projectsViewVisible = false;
  const projectsHome = document.getElementById('projects-home');
  if (projectsHome && projectsHome.parentNode) projectsHome.remove();
  const home = document.getElementById('project-home');
  if (home && home.parentNode) home.remove();
  const dash = document.getElementById('dashboards-home');
  if (dash && dash.parentNode) dash.remove();
  const pages = document.getElementById('pages-home');
  if (pages && pages.parentNode) pages.remove();
  const e = $('empty');
  if (e) e.remove();
}

function addMsg(role, text) {
  clearEmpty();
  transcriptMessages.push({ role, text: String(text || '') });
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  const who = document.createElement('div');
  who.className = 'who';
  if (role === 'assistant') {
    const i = document.createElement('i');
    i.setAttribute('aria-hidden', 'true');
    attachSparkReplay(i, true);
    i.append(mkSparkSvg());
    who.append(i, document.createTextNode('Muse'));
  } else {
    who.textContent = 'You';
  }
  const body = document.createElement('div');
  body.className = role === 'user' ? 'bubble' : 'abody';
  if (role === 'assistant') {
    renderMarkdown(body, String(text || ''));
    addCopyAll(body, text);
  } else {
    body.textContent = text;
  }
  closeStepGroup();
  div.append(who, body);
  if (role === 'assistant') div.append(ratingRow());
  transcript.append(div);
  keepThinkingLast();
  reveal(div, role === 'user' ? 10 : 16);
  scrollDown(role === 'user');   // the user's own message always jumps to bottom
}

let streamingMessageEl = null;
let streamingMessageBody = null;
// The draft is formatted while it streams, with the same markdown renderer as
// the final message: line breaks, lists, headings and code blocks take shape as
// they arrive instead of the reply showing as one run-on paragraph until the
// end. Re-rendering is capped at one pass per STREAM_RENDER_MS, so a long
// answer does not re-parse on every token.
const STREAM_RENDER_MS = 80;
let streamingRaw = '';
let streamingTimer = null;
let streamingRenderedAt = 0;
function flushStreamingRender() {
  if (streamingTimer) { clearTimeout(streamingTimer); streamingTimer = null; }
  if (!streamingMessageBody) return;
  streamingMessageBody.replaceChildren();
  renderMarkdown(streamingMessageBody, streamingRaw);
  streamingRenderedAt = Date.now();
}
function clearStreamingMessage() {
  if (streamingTimer) { clearTimeout(streamingTimer); streamingTimer = null; }
  streamingMessageEl?.remove();
  streamingMessageEl = null;
  streamingMessageBody = null;
  streamingRaw = '';
}
function appendStreamingText(text) {
  if (!text) return;
  clearEmpty();
  if (!streamingMessageEl) {
    streamingMessageEl = document.createElement('div');
    streamingMessageEl.className = 'msg assistant streaming-draft';
    const who = document.createElement('div'); who.className = 'who'; who.textContent = 'Muse';
    streamingMessageBody = document.createElement('div'); streamingMessageBody.className = 'abody';
    streamingMessageEl.append(who, streamingMessageBody);
    transcript.append(streamingMessageEl);
    keepThinkingLast();
  }
  streamingRaw += text;
  const wait = STREAM_RENDER_MS - (Date.now() - streamingRenderedAt);
  if (wait <= 0) flushStreamingRender();
  else if (!streamingTimer) streamingTimer = setTimeout(() => { streamingTimer = null; flushStreamingRender(); scrollDown(); }, wait);
  scrollDown();
}

/* ---------- markdown rendering (offline, DOM-built, injection-safe) ----------
   Everything is document.createElement/textContent — no innerHTML with
   message-derived strings, so model output can never inject markup.
   Supported: fenced code with lang header + copy, inline code, headings,
   bold/italic, unordered/ordered lists, tables, blockquotes, hr, links. */

const KW = new Set(('abstract as assert async await base bool break byte case catch char checked class const constructor ' +
  'continue dark default delegate delete do double dynamic else enum event explicit export extends extern false final finally ' +
  'float fn for func function get go goto if impl implements import in inline instanceOf int interface internal is lateinit ' +
  'let lock long match mod mut namespace native new nil nonlocal null object operator out override package partial pass print ' +
  'private protected public raise readonly record ref register return sealed self set short signed sizeof static string struct ' +
  'super switch synchronized template this throw throws trait transient true try type typedef typeof union unsafe use using val ' +
  'var virtual void volatile when where while with yield').split(' '));

function mdText(el, s) {
  // inline pass: `code`, **bold**, *italic*, [text](url) — DOM only
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(\[[^\]\n]+\]\([^)\s]+\))/g;
  let last = 0, m;
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) el.append(document.createTextNode(s.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('`')) {
      const c = document.createElement('code');
      c.className = 'inline';
      c.textContent = tok.slice(1, -1);
      el.append(c);
    } else if (tok.startsWith('**')) {
      const b = document.createElement('strong');
      b.textContent = tok.slice(2, -2);
      el.append(b);
    } else if (tok.startsWith('*')) {
      const em = document.createElement('em');
      em.textContent = tok.slice(1, -1);
      el.append(em);
    } else {
      const a = document.createElement('a');
      const cut = tok.indexOf('](');
      a.textContent = tok.slice(1, cut);
      const url = tok.slice(cut + 2, -1);
      if (/^https?:\/\//i.test(url)) a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      el.append(a);
    }
    last = re.lastIndex;
  }
  if (last < s.length) el.append(document.createTextNode(s.slice(last)));
}

// tiny syntax tint for the code body — comments, strings, numbers, keywords.
// Tokenizes with one regex pass; escapes nothing because everything lands via textContent.
function mdCode(container, code) {
  const re = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|(\w+)|(\n|.)/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    if (m[1]) { const s = document.createElement('span'); s.className = 'tok-com'; s.textContent = m[1]; container.append(s); }
    else if (m[2]) { const s = document.createElement('span'); s.className = 'tok-str'; s.textContent = m[2]; container.append(s); }
    else if (m[3]) { const s = document.createElement('span'); s.className = 'tok-num'; s.textContent = m[3]; container.append(s); }
    else if (m[4]) {
      if (KW.has(m[4])) { const s = document.createElement('span'); s.className = 'tok-kw'; s.textContent = m[4]; container.append(s); }
      else container.append(document.createTextNode(m[4]));
    } else container.append(document.createTextNode(m[5]));
  }
}

async function copyTextToClipboard(text) {
  const value = String(text || '');
  // Try the Clipboard API first; if it is unavailable or throws (common in Electron file:// renderers), fall back to execCommand.
  if (navigator.clipboard) {
    try { await navigator.clipboard.writeText(value); return true; } catch {}
  }
  const ta = document.createElement('textarea');
  ta.value = value; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0'; ta.style.pointerEvents = 'none';
  document.body.append(ta); ta.select(); ta.setSelectionRange(0, value.length);
  const ok = document.execCommand('copy'); ta.remove();
  if (ok) return true;
  // Last stop: the main process clipboard always works (no focus required).
  try { return Boolean(await window.muse.clipboardWrite(value)); } catch { return false; }
}
function addCopyAll(body, rawText) {
  // small "copy" affordance under assistant replies — copies the raw markdown
  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;justify-content:flex-end;margin-top:6px;';
  const btn = document.createElement('button');
  btn.className = 'cb-copy';
  btn.textContent = 'copy all';
  btn.addEventListener('click', async () => {
    const ok = await copyTextToClipboard(String(rawText || body.textContent || ''));
    btn.textContent = ok ? 'copied' : 'failed';
    btn.classList.add('ok');
    setTimeout(() => { btn.textContent = 'copy all'; btn.classList.remove && btn.classList.remove('ok'); }, 1400);
  });
  bar.append(btn);
  body.append(bar);
}

function renderMarkdown(root, text) {
  root.classList.add('md');
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  const flushList = (items, ordered) => {
    if (!items.length) return;
    const ul = document.createElement(ordered ? 'ol' : 'ul');
    for (const it of items) {
      const li = document.createElement('li');
      mdText(li, it);
      ul.append(li);
    }
    root.append(ul);
  };
  while (i < lines.length) {
    const line = lines[i];
    // fenced code
    const fence = line.match(/^\s*```(\w[\w+#.-]*)?\s*$/);
    if (fence) {
      const lang = fence[1] || 'code';
      const block = document.createElement('div');
      block.className = 'codeblock';
      const head = document.createElement('div');
      head.className = 'cb-head';
      const lb = document.createElement('span');
      lb.className = 'cb-lang';
      lb.textContent = lang;
      const cp = document.createElement('button');
      cp.className = 'cb-copy';
      cp.textContent = 'copy';
      head.append(lb, cp);
      const pre = document.createElement('pre');
      const codeEl = document.createElement('code');
      const bodyLines = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { bodyLines.push(lines[i]); i++; }
      i++;   // skip closing fence
      const codeText = bodyLines.join('\n');
      mdCode(codeEl, codeText);
      pre.append(codeEl);
      block.append(head, pre);
      cp.addEventListener('click', async () => {
        try { const ok = await copyTextToClipboard(codeText); cp.textContent = ok ? 'copied' : 'failed'; }
        catch { cp.textContent = 'failed'; }
        cp.classList.add('ok');
        setTimeout(() => { cp.textContent = 'copy'; if (cp.classList.remove) cp.classList.remove('ok'); }, 1400);
      });
      root.append(block);
      continue;
    }
    // heading
    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      const el = document.createElement('h' + h[1].length);
      mdText(el, h[2]);
      root.append(el);
      i++;
      continue;
    }
    // hr
    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
      root.append(document.createElement('hr'));
      i++;
      continue;
    }
    // table: | a | b | / | - | - | / rows...
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const parseRow = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const heads = parseRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(parseRow(lines[i])); i++; }
      const table = document.createElement('table');
      const thead = document.createElement('thead');
      const trh = document.createElement('tr');
      for (const c of heads) { const th = document.createElement('th'); mdText(th, c); trh.append(th); }
      thead.append(trh);
      const tbody = document.createElement('tbody');
      for (const r of rows) {
        const tr = document.createElement('tr');
        for (const c of r) { const td = document.createElement('td'); mdText(td, c); tr.append(td); }
        tbody.append(tr);
      }
      table.append(thead, tbody);
      root.append(table);
      continue;
    }
    // blockquote
    if (/^\s*>\s?/.test(line)) {
      const q = document.createElement('blockquote');
      const parts = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { parts.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      mdText(q, parts.join(' '));
      root.append(q);
      continue;
    }
    // lists (gather consecutive)
    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items = [];
      while (i < lines.length && (ordered ? /^\s*\d+[.)]\s+/.test(lines[i]) : /^\s*[-*]\s+/.test(lines[i]))) {
        items.push(lines[i].replace(ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*]\s+/, ''));
        i++;
      }
      flushList(items, ordered);
      continue;
    }
    // blank
    if (!line.trim()) { i++; continue; }
    // paragraph: gather until blank/structural
    const para = [line];
    i++;
    while (i < lines.length && lines[i].trim() &&
      !/^\s*```/.test(lines[i]) && !/^#{1,3}\s/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^\s*>/.test(lines[i]) && !/^\s*\|/.test(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    const p = document.createElement('p');
    mdText(p, para.join('\n'));
    root.append(p);
  }
}

// Execution cards share the existing call-id map with transcript lifecycle handling.
const openCards = new Map();
const activityUI = window.MuseActivity.create({ transcript, openCards, clearEmpty, reveal, scrollDown });
/* ---------- the steps of one turn ----------
 * The tools a turn ran belong together: one block with a count reads as one
 * piece of work, where one card per tool reads as a pile. The block is
 * closed when the next message arrives, so each turn keeps its own steps. */
let stepGroupEl = null;
let stepCount = 0;

function closeStepGroup() { stepGroupEl = null; stepCount = 0; }

// "Thinking…" belongs under the newest thing on screen. It is created once per
// turn, so anything added after it would otherwise land above the indicator
// and the turn would read out of order.
function keepThinkingLast() {
  if (!thinkingEl || transcript.lastElementChild === thinkingEl) return;
  thinkingEl.remove();
  transcript.append(thinkingEl);
}

function openStepGroup() {
  if (stepGroupEl && stepGroupEl.isConnected) return stepGroupEl;
  const group = document.createElement('div');
  group.className = 'turn-steps';
  group.dataset.collapsed = '0';
  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'turn-steps-head';
  head.setAttribute('aria-expanded', 'true');
  const chevron = document.createElement('span');
  chevron.className = 'turn-steps-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.textContent = '⌄';
  const label = document.createElement('span');
  label.className = 'turn-steps-label';
  label.textContent = 'Worked for 1 step';
  head.append(chevron, label);
  const body = document.createElement('div');
  body.className = 'turn-steps-body';
  group.append(head, body);
  head.addEventListener('click', () => {
    const collapsed = group.dataset.collapsed === '1';
    group.dataset.collapsed = collapsed ? '0' : '1';
    head.setAttribute('aria-expanded', String(collapsed));
  });
  transcript.append(group);
  stepGroupEl = group;
  stepCount = 0;
  return group;
}

function addStep(card) {
  const group = openStepGroup();
  const body = group.querySelector('.turn-steps-body');
  if (!body) return;
  body.append(card);
  stepCount++;
  const label = group.querySelector('.turn-steps-label');
  if (label) label.textContent = `Worked for ${stepCount} step${stepCount === 1 ? '' : 's'}`;
  keepThinkingLast();
}

// Run an append and move whatever it added into the current step group.
function captureStep(add) {
  const before = transcript.lastElementChild;
  try { add(); } catch (e) { reportError(e); return; }
  const after = transcript.lastElementChild;
  if (!after || after === before) return;
  if (after.classList.contains('activity-card') || after.classList.contains('subagent-card') || after.classList.contains('tool-row')) addStep(after);
}

function addToolRow(event) { captureStep(() => activityUI.add(event)); }
function addDeniedRow(name, reason) { activityUI.denied(name, reason); }

function addSysNote(text, warn, cls) {
  // System notes never displace the empty-state hero: while the transcript
  // holds only notes (no conversation, no tool cards), the hero stays and the
  // notes stack as centered chips beneath it.
  if (transcript.querySelector('.msg, .activity-card, .thinking')) clearEmpty();
  const div = document.createElement('div');
  div.className = 'sysnote' + (warn ? ' warn' : '') + (cls ? ' ' + cls : '');
  div.setAttribute('role', warn ? 'alert' : 'status');
  if (!warn) div.setAttribute('aria-live', 'polite');
  div.textContent = text;
  transcript.append(div);
  keepThinkingLast();
  reveal(div, 6);
  scrollDown();
  return div;
}

let thinkingEl = null;
let thinkingStatusEl = null;
let thinkingTimer = null;
let thinkingStartedAt = 0;
function setThinkingStatus(text) {
  if (!thinkingEl || !thinkingStatusEl) return;
  thinkingStatusEl.textContent = text;
  thinkingEl.setAttribute('aria-label', text);
}
function showThinking(on) {
  if (on && !thinkingEl) {
    thinkingEl = document.createElement('div');
    thinkingEl.className = 'thinking';
    thinkingEl.setAttribute('role', 'status');
    thinkingEl.setAttribute('aria-live', 'polite');
    thinkingStatusEl = document.createElement('span');
    thinkingStatusEl.className = 'thinking-label';
    thinkingStatusEl.textContent = 'Thinking…';
    const bar = document.createElement('span');
    bar.className = 'bar';
    bar.append(document.createElement('i'), document.createElement('i'), document.createElement('i'), document.createElement('i'));
    const elapsed = document.createElement('span');
    elapsed.className = 'thinking-elapsed';
    elapsed.setAttribute('aria-hidden', 'true');
    thinkingEl.append(thinkingStatusEl, elapsed, bar);
    transcript.append(thinkingEl);
    reveal(thinkingEl, 8);
    thinkingStartedAt = Date.now();
    thinkingTimer = setInterval(() => {
      if (!thinkingEl) return;
      const seconds = Math.floor((Date.now() - thinkingStartedAt) / 1000);
      elapsed.textContent = seconds >= 8 ? `Still working · ${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}` : '';
    }, 1000);
    scrollDown();
  } else if (!on) {
    if (thinkingTimer !== null) clearInterval(thinkingTimer);
    thinkingTimer = null;
    if (thinkingEl) thinkingEl.remove();
    thinkingEl = null;
    thinkingStatusEl = null;
  }
}

/* ---------- agent events ---------- */

const subagentUI = window.MuseSubagents?.create({ transcript, clearEmpty,
  activity: text => wbEvent(text, 'tool'),
  count: count => { $('subagent-count').textContent = count ? `${count} running` : 'Ready'; },
});

function handleAgentEvent(ev) {
  boxUI?.event(ev);
  sandboxUI?.event?.(ev);
  if (ev.name?.startsWith('mcp__box__')) for (const image of ev.result?.images || []) boxUI?.handleImage(image);
  if (loadingSession && ev.type.startsWith('restored_')) { restoredEvents.push(ev); return; }
  designUI?.agentEvent(ev);
  if (ev.subagent || ev.type === 'subagent_start' || ev.type === 'subagent_done') {
    subagentUI?.handle(ev);
    return;
  }
  switch (ev.type) {
    case 'delta':
      setThinkingStatus('Writing response…');
      appendStreamingText(ev.text);
      break;
    case 'stream_reset':
      clearStreamingMessage();
      break;
    case 'message':
      clearStreamingMessage();
      if (ev.text && ev.text.trim()) addMsg('assistant', ev.text);
      break;
    case 'tool_call':
      setThinkingStatus(`Using ${String(ev.name || 'a tool').replace(/^mcp__[^_]+__/, '').replaceAll('_', ' ')}…`);
      if (ev.name !== 'spawn_agent') addToolRow({ id: ev.id, name: ev.name, args: ev.args });
      wbCounters.tools++; wbUpdateDetails(); wbEvent(stepPhrase(ev.name, ev.args), 'tool');
      break;
    case 'tool_result':
      setThinkingStatus('Thinking…');
      if (ev.name === 'spawn_agent' && !ev.denied) {
        if (ev.result && !ev.result.ok && !ev.result.subagentId) addSysNote(ev.result.error || 'Subagent could not start.', true);
        break;
      }
      if (ev.denied) addDeniedRow(ev.name, ev.reason);
      else addToolRow({ id: ev.id, name: ev.name, args: null, result: ev.result });
      if (ev.name === 'create_dashboard' && ev.result && ev.result.ok && ev.result.id) addDashboardChip(ev.result);
      if (ev.name === 'visual_render' && ev.result && ev.result.ok && ev.result.path) addVisualPageChip(ev.result);
      if (ev.name === 'critique' && ev.result && ev.result.ok) addCritiqueChip(ev.result);
      if (ev.name === 'cite_source' && ev.result && ev.result.ok) addSourcesChip(ev.result);
      break;
    case 'info':
      if (/compaction/.test(ev.text)) addSysNote(ev.text, false, 'mem');
      else if (/^sentinel: private data read/.test(ev.text || '')) addSysNote('A private file was read. Network access is limited to approved hosts for this conversation.', false, 'sentinel');
      else addSysNote(ev.text, ev.text.startsWith('sentinel'));
      break;
    case 'error':
      // Errors do NOT clear busy: the owning send promise decides the terminal
      // state. Memory hiccups arrive as info (main remaps them); this is for
      // real errors mid-run, which the turn will also report as error→done.
      const error = String(ev.text || '');
      clearStreamingMessage();
      wbEvent('Error: ' + userFacingAgentError(ev.text), 'err');
      if (!turnErrorsDisplayed.has(error)) {
        turnErrorsDisplayed.add(error);
        addErrorNote(error);
      }
      break;
    case 'question':
      break;   // handled by onQuestion listener
    case 'question_resolved':
      if(ev.cancelled && currentQuestion?.id===ev.id){currentQuestion=null;$('question').classList.remove('active');composer.style.display='flex';}
      break;   // handled by onQuestion listener
    case 'cancelled':
      addSysNote(t('composer.stopping', 'Stopping…'));
      break;
    case 'goal_round':
    case 'queue_started':
      // a queued message (or the next goal round) began running — same visual contract as a fresh send
      turnErrorsDisplayed = new Set();
      setBusy(true);
      showThinking(true);
      $('crumb').textContent = t('crumb.working', 'Working…'); wbSetStatus(t('wb.working', 'Working…'));
      break;
    case 'done':
      clearStreamingMessage();
      showThinking(false);
      setBusy(false);
      if (ev.usage) {
        if (ev.tokensMissing) sessionUsage.approximate = true;
        for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
          if (typeof ev.usage[k] === 'number') sessionUsage[k] = (sessionUsage[k] || 0) + ev.usage[k];
        }
        wbUpdateDetails();
      }
      if (typeof ev.toolErrors === 'number' && ev.toolErrors > 0) { sessionToolErrors += ev.toolErrors; wbUpdateDetails(); }
      if (ev.runId || ev.files) {
        addRunRow({
          runId: ev.runId || ('live-' + Date.now()),
          request: ev.request || '',
          startedAt: typeof ev.durationMs === 'number' ? new Date(Date.now() - ev.durationMs).toISOString() : null,
          endedAt: new Date().toISOString(),
          durationMs: typeof ev.durationMs === 'number' ? ev.durationMs : null,
          outcome: ev.outcome || (ev.reason === 'error' ? 'error' : ev.reason || 'complete'),
          usage: ev.usage || null,
          tokensMissing: !!ev.tokensMissing,
          toolErrors: Number(ev.toolErrors) || 0,
          files: ev.files || { read: [], written: [], truncated: false },
        });
        void loadRunLedger();
      }
      if (ev.checkpoint && ev.checkpoint.files && ev.checkpoint.files.length) addUndoChip(ev.checkpoint);
      refreshSessions();
      break;
    case 'restored_user': addMsg('user', ev.text); break;
    case 'restored_assistant': addMsg('assistant', ev.text); break;
    case 'restored_tool': addToolRow({ name: ev.name, args: null, restored: true }); break;
    case 'session-restored': addSysNote(`session loaded: ${ev.title}`, false, 'mem'); crumbTitle = ev.title || 'Session'; wbUpdateDetails(); break;
  }
}
window.muse?.onAgentEvent(handleAgentEvent);

/* ---------- approval flow ---------- */

// The card states the request's scope and what ends the gate before the
// decision is taken; the record line names the signed request digest.
function setApprovalFacts(record) {
  const facts = $('approval-facts');
  const line = $('approval-record');
  if (!record) {
    if (facts) facts.hidden = true;
    if (line) line.hidden = true;
    return;
  }
  const exitFor = (when) => ((record.exit || []).find(x => x.when === when) || {}).then || '';
  if (facts) {
    facts.hidden = false;
    $('approval-scope').textContent = record.scope
      ? `${record.scope.label} — ${record.scope.detail}` : 'Not stated';
    $('approval-exit-allow').textContent = exitFor('allow');
    $('approval-exit-deny').textContent = exitFor('deny');
    $('approval-exit-timeout').textContent = exitFor('timeout');
  }
  if (line) {
    line.hidden = false;
    $('approval-record-id').textContent = record.short || String(record.digest || '').slice(0, 12);
    $('approval-record-note').textContent = record.keyFingerprint
      ? `signed by this install · key ${record.keyFingerprint}` : '';
  }
}

const DECIDED_BY = { user: 'you', timeout: 'timeout', mode_changed: 'the permission change', sandbox_stopped: 'the sandbox stop' };

// A decision leaves an inspectable record in the transcript: the short digest
// opens the stored receipt and the live signature check.
function addApprovalReceipt(receipt, text, denied) {
  const digest = receipt && receipt.requestDigest ? String(receipt.requestDigest) : '';
  const short = digest.slice(0, 12);
  wbEvent(digest ? `${receipt.decision === 'allow' ? 'Allowed' : 'Denied'} ${receipt.tool} · ${short}` : text);
  if (!digest) { addSysNote(text, denied); return; }
  const wrap = document.createElement('div');
  wrap.className = 'record-note' + (denied ? ' warn' : '');
  wrap.setAttribute('role', denied ? 'alert' : 'status');
  const label = document.createElement('span');
  label.className = 'record-text';
  label.textContent = `${text} · record ${short}`;
  const inspect = document.createElement('button');
  inspect.type = 'button';
  inspect.className = 'record-inspect';
  inspect.textContent = tr('approval.inspect', 'Inspect record');
  inspect.setAttribute('aria-expanded', 'false');
  const detail = document.createElement('div');
  detail.className = 'record-detail';
  detail.hidden = true;
  inspect.addEventListener('click', async () => {
    if (!detail.hidden) {
      detail.hidden = true; inspect.textContent = tr('approval.inspect', 'Inspect record');
      inspect.setAttribute('aria-expanded', 'false');
      return;
    }
    detail.hidden = false; inspect.textContent = tr('approval.hide', 'Hide record');
    inspect.setAttribute('aria-expanded', 'true');
    detail.textContent = tr('approval.checking', 'Checking the signature…');
    try {
      const res = await window.muse?.inspectApproval?.(digest);
      detail.replaceChildren();
      if (!res || !res.ok) { detail.textContent = (res && res.error) || 'This record could not be read.'; return; }
      const r = res.receipt || {};
      const rows = [
        ['Decision', r.decision === 'allow' ? 'Allow once' : 'Deny'],
        ['Decided by', DECIDED_BY[r.decidedBy] || r.decidedBy || 'unknown'],
        ['Decided at', r.decidedAt ? new Date(r.decidedAt).toLocaleString() : 'unknown'],
        ['Scope', r.scope ? `${r.scope.label} — ${r.scope.detail}` : 'not recorded'],
        ['Request', digest],
        ['Signature', res.valid ? `valid · key ${r.keyFingerprint || '—'}` : 'NOT valid — the record was altered or the key changed'],
      ];
      for (const [k, v] of rows) {
        const row = document.createElement('div');
        row.className = 'record-detail-row' + (k === 'Signature' && !res.valid ? ' bad' : '');
        const key = document.createElement('span'); key.textContent = k;
        const val = document.createElement('code'); val.textContent = v;
        row.append(key, val);
        detail.append(row);
      }
    } catch (e) { detail.textContent = 'This record could not be checked.'; }
  });
  wrap.append(label, inspect, detail);
  if (transcript.querySelector('.msg, .activity-card, .thinking')) clearEmpty();
  transcript.append(wrap);
  reveal(wrap, 6);
  scrollDown();
}

// What a shell command does, in a sentence, for the approval card. Only
// well-known commands are described; anything else gets no guess.
function explainCommand(command) {
  const parts = String(command || '').split(/\s*(?:&&|\|\||;|\n)\s*/).map(x => x.trim()).filter(Boolean);
  const out = [];
  const say = text => { if (text && !out.includes(text)) out.push(text); };
  for (const raw of parts) {
    const c = raw.replace(/^(sudo|npx|call)\s+/i, '');
    const lc = c.toLowerCase();
    if (/^cd\b|^set-location\b|^pushd\b/.test(lc)) continue;
    if (/^(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|^(pytest|jest|vitest|cargo test|go test|dotnet test|mvn test|gradle test)\b|^python\s+-m\s+(pytest|unittest)\b/.test(lc)) say("Runs the project's tests. It does not change your files.");
    else if (/^(npm|pnpm|yarn|bun)\s+(i|install|add|ci)\b|^pip3?\s+install\b|^python\s+-m\s+pip\s+install\b|^cargo\s+add\b|^go\s+get\b|^winget\s+install\b|^choco\s+install\b/.test(lc)) say('Installs packages. It downloads code from the internet and changes the project\'s dependencies.');
    else if (/^(npm|pnpm|yarn|bun)\s+(run\s+)?(build|compile)\b|^(cargo|go|dotnet)\s+build\b|^tsc\b|^make\b/.test(lc)) say('Builds the project. It writes build output, such as a dist folder.');
    else if (/^(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|start|serve|preview)\b|^(cargo|go)\s+run\b|^python\s+-m\s+http\.server\b/.test(lc)) say('Starts the app or a local server.');
    else if (/^(npm|pnpm|yarn|bun)\s+(run\s+)?(lint|format|fmt|typecheck)\b|^(eslint|prettier)\b/.test(lc)) say(/--fix|--write|format|fmt/.test(lc) ? 'Checks the code style and fixes what it can. It may change files.' : 'Checks the code for problems. It does not change your files.');
    else if (/^git\s+(status|diff|log|show|branch\s*$|remote\s+-v|blame)\b/.test(lc)) say('Looks at the git history or changes. It does not change anything.');
    else if (/^git\s+(add|commit)\b/.test(lc)) say('Saves changes in git on this computer.');
    else if (/^git\s+push\b/.test(lc)) say('Uploads your commits to the remote repository, where others can see them.');
    else if (/^git\s+(pull|fetch|clone)\b/.test(lc)) say('Downloads changes from a remote git repository.');
    else if (/^git\s+(checkout|switch|reset|restore|clean|stash|rebase|merge)\b/.test(lc)) say('Changes which version of the files you have. Unsaved changes can be lost.');
    else if (/^(rm|del|rmdir|rd|remove-item|erase)\b/.test(lc)) say('Deletes files or folders.');
    else if (/^(mv|move|ren|rename|move-item|rename-item)\b/.test(lc)) say('Moves or renames files.');
    else if (/^(cp|copy|xcopy|robocopy|copy-item)\b/.test(lc)) say('Copies files.');
    else if (/^(mkdir|md|new-item)\b/.test(lc)) say('Creates a folder or file.');
    else if (/^(ls|dir|get-childitem|gci|tree|pwd|get-location)\b/.test(lc)) say('Lists files. It does not change anything.');
    else if (/^(cat|type|get-content|gc|head|tail|more|less|wc|find|findstr|grep|rg|select-string|sls)\b/.test(lc)) say('Reads files. It does not change anything.');
    else if (/^(echo|write-host|write-output)\b/.test(lc) && !/>/.test(lc)) say('Prints text. It does not change anything.');
    else if (/^(curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm)\b/.test(lc)) say('Contacts a website or web service.');
    else if (/^(node|python3?|py|deno|bun|ruby|php|pwsh|powershell)\s+\S/.test(lc)) say(`Runs ${c.split(/\s+/).slice(1).find(w => !w.startsWith('-')) || 'a script'}. What it changes depends on that script.`);
    else if (/^(npm|pnpm|yarn|bun)\s+run\s+(\S+)/.test(lc)) say(`Runs the project's "${lc.match(/run\s+(\S+)/)[1]}" script.`);
  }
  return out.slice(0, 3).join(' ');
}
window.muse?.onApprovalRequest((req) => {
  $('approval-title').textContent = req.subagent ? `${subagentUI?.label(req.subagentId) || 'Subagent'} needs approval` : 'Your approval is required';
  currentApproval = req;
  composer.style.display = 'none';
  approvalBox.classList.add('active');
  const action = window.MuseActivity.describe(req.tool, req.args || {});
  $('approval-action').textContent = action.title;
  $('approval-tool').textContent = `${action.category} · ${req.tool}`;
  const explained = req.tool === 'shell' ? explainCommand(req.args && req.args.command) : '';
  const remember = $('btn-allow-session');
  if (remember) remember.hidden = !(req.tool === 'shell' && req.canRemember && !req.subagent);
  $('approval-description').textContent = req.tool === 'shell' ? (explained ? `Muse wants to run this command. ${explained}` : 'Muse wants to run this command on your computer. Check it before you allow it.')
    : req.tool === 'write_file' ? 'Muse wants to write the following content to this file.'
    : req.tool === 'read_file' || req.tool === 'list_dir' ? 'Muse wants to access this location.' : 'Muse wants to use this tool. Review the request before continuing.';
  $('approval-args').textContent = action.input;
  $('approval-raw').textContent = JSON.stringify(req.args || {}, null, 2);
  setApprovalFacts(req.record || null);
  $('btn-deny').focus();
  updateStatusStrip();
});

window.muse?.onApprovalResolved((result) => {
  if (!currentApproval || currentApproval.id !== result.id) return;
  currentApproval = null;
  approvalBox.classList.remove('active');
  composer.style.display = 'flex';
  $('btn-allow').disabled = $('btn-deny').disabled = false;
  setApprovalFacts(null);
  addApprovalReceipt(result.receipt, result.decision === 'allow'
    ? 'permission mode changed: request approved by the current policy'
    : 'permission mode changed: request blocked by the current policy', result.decision === 'deny');
  // Resolving approval does not finish the turn; terminal agent events own busy.
});

// Approval timed out server-side: restore composer so the agent is never stuck.
window.muse?.onApprovalExpired((payload) => {
  if (!currentApproval) return;
  currentApproval = null;
  approvalBox.classList.remove('active');
  composer.style.display = 'flex';
  setApprovalFacts(null);
  addApprovalReceipt(payload && payload.receipt, 'approval timed out: request denied automatically', true);
  if (busy) setBusy(false);
  updateStatusStrip();
});

async function answerApproval(approved, remember = false) {
  if (!currentApproval) return;
  const req = currentApproval;
  $('btn-allow').disabled = $('btn-deny').disabled = true;
  try {
    const res = await window.muse.respondApproval(req.id, approved, remember);
    if (!currentApproval || currentApproval.id !== req.id) return;
    if (!res || !res.ok) throw new Error(res && res.error || 'Approval response failed. Retry or deny.');
    currentApproval = null;
    approvalBox.classList.remove('active'); composer.style.display = 'flex';
    setApprovalFacts(null);
    addApprovalReceipt(res.receipt, approved ? (res.remembered ? 'allowed by you for this session: this exact command runs without asking until you start a new session' : 'approved by you') : 'denied by you', !approved);
  } catch (e) { if (currentApproval && currentApproval.id === req.id) reportError(e); }
  finally { $('btn-allow').disabled = $('btn-deny').disabled = false; }
}
$('btn-allow').addEventListener('click', () => answerApproval(true));
$('btn-allow-session')?.addEventListener('click', () => answerApproval(true, true));
$('btn-deny').addEventListener('click', () => answerApproval(false));

/* ---------- agent questions (human-in-the-loop) ---------- */

let currentQuestion = null;

window.muse?.onQuestion((q) => {
  $('question-title').textContent = q.subagent ? `${subagentUI?.label(q.subagentId) || 'Subagent'} has a question` : 'The agent has a question';
  currentQuestion = q;
  const box = $('question');
  $('question-text').textContent = q.question || 'The agent has a question.';
  const opts = $('question-options');
  opts.replaceChildren();
  for (const o of (q.options || [])) {
    const b = document.createElement('button');
    b.className = 'q-opt';
    b.textContent = o;
    b.addEventListener('click', () => answerQuestion(o));
    opts.append(b);
  }
  opts.style.display = (q.options || []).length ? 'flex' : 'none';
  composer.style.display = 'none';
  box.classList.add('active');
  $('question-answer').focus();
});

async function answerQuestion(answer, cancelled) {
  if (!currentQuestion) return;
  const q = currentQuestion;
  currentQuestion = null;
  $('question').classList.remove('active');
  composer.style.display = 'flex';
  try { await window.muse.answerQuestion(q.id, cancelled ? '' : (answer || ''), !!cancelled); }
  catch (e) { reportError(e); }
  if (cancelled) addSysNote('question skipped: the agent continues without it');
}
$('question-answer').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); answerQuestion($('question-answer').value.trim()); }
});
$('question-send').addEventListener('click', () => answerQuestion($('question-answer').value.trim()));
$('question-skip').addEventListener('click', () => answerQuestion('', true));

/* ---------- cancel button ---------- */
const cancelBtn = $('btn-cancel-turn');
cancelBtn.addEventListener('click', async () => {
  if (!busy) return;
  // The press is acknowledged immediately: the label says what is happening
  // and the button stays disabled until the run really ended. Re-enabling it
  // after a fixed delay made it clickable again while the turn was still
  // winding down - which read as "Stop does not work".
  cancelBtn.disabled = true;
  cancelBtn.textContent = t('composer.stopping', 'Stopping…');
  try { await window.muse.cancel(); } catch { /* the run may have ended first */ }
});

/* ---------- composer ---------- */

function setBusy(b) {
  busy = b;
  sendBtn.disabled = b || loadingSession || switchingModel;
  modelUI?.busyChanged();
  boxUI?.busyChanged();
  sandboxUI?.busyChanged();
  learningUI?.busyChanged();
  designUI?.busyChanged();
  designUI?.setBusy(b);
  cancelBtn.style.display = b ? 'inline-block' : 'none';
  // The run ended (or a new one starts): restore the button for the next turn.
  cancelBtn.disabled = false;
  cancelBtn.textContent = t('composer.stop', 'Stop');
  input.disabled = b || loadingSession;
  $('btn-new').disabled = b || loadingSession;
  if (!b) { input.focus(); autosize(); }
  updateStatusStrip();
}

function newCommandId() {
  try { return crypto.randomUUID(); } catch { return 'cmd-' + Date.now() + '-' + Math.floor(Math.random() * 1e6); }
}
/* ---------- answer feedback: explicit liked / disliked markers ---------- */
async function gradeLatestAnswer(rating) {
  try {
    const res = await window.muse.feedbackGrade(rating);
    if (!res || !res.ok) { addSysNote(String(res && res.error || 'nothing to grade yet'), true); return; }
    const s = res.summary || {};
    const note = res.policy && res.policy.applied
      ? `answer ${rating === 1 ? 'liked' : 'disliked'}: answer style adjusted from ${s.liked} liked / ${s.disliked} disliked`
      : `answer ${rating === 1 ? 'liked' : 'disliked'} (${s.liked} liked · ${s.disliked} disliked): a few more grades and the style adapts`;
    addSysNote(note, false, 'mem');
  } catch (e) { reportError(e); }
}
// Each answer carries a tiny rate control; the grade becomes an explicit
// marker and the adaptive policy adjusts the answer style from it.
// Crisp line icons instead of emoji — the control reads as part of the
// interface rather than a reaction sticker.
function ratingIcon(down) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const mk = (d) => { const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', d); return p; };
  svg.append(
    mk('M7 21V10.5l4.6-8A2.4 2.4 0 0 1 14 5.8L13.2 9h5.3a2 2 0 0 1 2 2.4l-1.3 7.4a2 2 0 0 1-2 1.7H7z'),
    mk('M7 10.5H4.2A1.2 1.2 0 0 0 3 11.7v8.1a1.2 1.2 0 0 0 1.2 1.2H7'),
  );
  if (down) svg.style.transform = 'scaleY(-1)';
  return svg;
}

function ratingRow() {
  const row = document.createElement('div');
  row.className = 'msg-rate';
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', 'Rate this answer');
  const state = document.createElement('span');
  state.className = 'rate-state';
  state.textContent = 'Rate';
  const buttons = [];
  const mk = (icon, rating, label) => {
    const b = document.createElement('button');
    b.className = 'rate-btn';
    b.type = 'button';
    b.append(icon);
    b.title = label;
    b.setAttribute('aria-label', label);
    b.setAttribute('aria-pressed', 'false');
    b.setAttribute('data-rating', String(rating));
    buttons.push({ el: b, rating });
    b.addEventListener('click', async () => {
      try {
        // A repeat click on the same thumb is already recorded: do not grade twice.
        if (row.getAttribute('data-rated') === String(rating)) return;
        const res = await window.muse.feedbackGrade(rating);
        if (!res || !res.ok) { addSysNote(String(res && res.error || 'could not record that'), true); return; }
        row.setAttribute('data-rated', String(rating));
        state.textContent = rating === 1 ? 'Liked' : 'Not liked';
        for (const it of buttons) it.el.setAttribute('aria-pressed', String(it.rating === rating));
        const s = res.summary || {};
        const note = res.policy && res.policy.applied
          ? `Answer style updated from your feedback: ${res.policy.rules.length} rule(s) now reflect ${s.liked} liked / ${s.disliked} disliked answers.`
          : `Feedback recorded (${s.liked} liked · ${s.disliked} disliked). A few more grades and the answer style adapts.`;
        addSysNote(note, false, 'mem');
      } catch (e) { reportError(e); }
    });
    return b;
  };
  row.append(state, mk(ratingIcon(false), 1, 'Mark this answer as liked'), mk(ratingIcon(true), 0, 'Mark this answer as disliked'));
  return row;
}

/* ---------- attachments (PDF + images, OCR'd locally) ---------- */
let pendingAttachments = [];      // staged for the NEXT message
let attachModelCaps = null;       // what the selected model can do

function attachChip(a) {
  const el = document.createElement('div');
  el.className = 'attach-chip';
  el.dataset.kind = a.kind || 'image';
  el.title = a.error ? `${a.name}: ${a.error}` : `${a.name}: text extracted locally (${a.text_method === 'ocr' ? 'OCR' : 'text layer'})`;
  const icon = document.createElement('span');
  icon.className = 'attach-kind';
  icon.textContent = a.kind === 'pdf' ? 'PDF' : 'IMG';
  const name = document.createElement('span');
  name.className = 'attach-name';
  name.textContent = a.name;
  const meta = document.createElement('span');
  meta.className = 'attach-meta';
  meta.textContent = a.error ? 'no text' : (a.kind === 'pdf' ? `${a.pages || '?'}p` : (a.text_method === 'ocr' ? 'OCR' : 'text'));
  const x = document.createElement('button');
  x.className = 'attach-x';
  x.textContent = '×';
  x.setAttribute('aria-label', `Remove ${a.name}`);
  x.addEventListener('click', () => removeAttachment(a.id));
  el.append(icon, name, meta, x);
  return el;
}

function renderAttachmentStrip() {
  const strip = $('attach-strip');
  if (!strip) return;
  strip.replaceChildren();
  strip.hidden = pendingAttachments.length === 0;
  for (const a of pendingAttachments) strip.append(attachChip(a));
  if (pendingAttachments.length && attachModelCaps && !attachModelCaps.vision) {
    const note = document.createElement('span');
    note.className = 'attach-note';
    note.textContent = `${attachModelCaps.model || 'this model'} cannot see images: text extracted locally is sent instead`;
    strip.append(note);
  }
}

async function addAttachments(list) {
  const clean = (list || []).filter(a => a && a.id);
  if (!clean.length) return;
  const seen = new Set(pendingAttachments.map(a => a.id));
  for (const a of clean) if (!seen.has(a.id)) pendingAttachments.push(a);
  renderAttachmentStrip();
  try { attachModelCaps = await window.muse.attachCapabilities(); } catch { /* capability hint is optional */ }
  renderAttachmentStrip();
}

function removeAttachment(id) {
  pendingAttachments = pendingAttachments.filter(a => a.id !== id);
  renderAttachmentStrip();
  try { window.muse.attachRemove(id); } catch { /* the file stays on disk; harmless */ }
}

async function pickAttachments() {
  try {
    const res = await window.muse.attachPick();
    if (!res || res.cancelled) return;
    await addAttachments(res.attachments || []);
    for (const err of res.errors || []) addSysNote(`could not attach ${err.path}: ${err.error}`, true);
  } catch (e) { reportError(e); }
}

// Drag & drop and paste: resolve the dropped File to a disk path in the
// preload (File.path no longer exists) and hand it to the main process.
async function attachFromFileList(files) {
  const paths = [];
  for (const f of files) {
    const p = window.muse.pathForFile ? window.muse.pathForFile(f) : '';
    if (p) paths.push(p);
  }
  if (!paths.length) return false;
  try {
    const res = await window.muse.attachAdd(paths);
    await addAttachments(res.attachments || []);
    for (const err of res.errors || []) addSysNote(`could not attach ${err.path}: ${err.error}`, true);
    return true;
  } catch (e) { reportError(e); return false; }
}

let lastSentText = '';
async function submit(textOverride) {
  const text = typeof textOverride === 'string' ? textOverride.trim() : input.value.trim();
  if (!text || loadingSession || currentApproval || switchingModel) return false;
  if (!text.startsWith('/')) lastSentText = text;
  // /good and /bad are grades, not tasks: they never reach the agent as a
  // prompt — they record an explicit marker and let the adaptive policy act.
  const grade = /^\/(good|bad)\s*$/i.exec(text);
  if (grade) {
    input.value = '';
    autosize();
    await gradeLatestAnswer(grade[1].toLowerCase() === 'good' ? 1 : 0);
    return true;
  }
  // /research <topic> runs the research orchestrator (plan -> search -> read
  // -> draft -> critique -> revise) instead of chatting with the agent.
  const researchCmd = /^\/research\s+(.+)$/i.exec(text);
  if (researchCmd) {
    input.value = '';
    autosize();
    await runResearchBrief(researchCmd[1].trim());
    return true;
  }
  // /skill off, or /<skill-name> [task]: skills for the rest of the session.
  if (/^\/?(please\s+)?(remember|forget)\b/i.test(text) && await handleMemoryCommand(text)) return true;
  if (text.startsWith('/') && await handleSkillCommand(text)) return true;
  // /antislop [core|ui|copy|human|mobile|code|all|off] puts the design
  // rulebook in force for the session (or takes it off again).
  const antiCmd = /^\/antislop\b\s*(.*)$/i.exec(text);
  if (antiCmd) {
    input.value = '';
    autosize();
    await applyAntislopRules(antiCmd[1].trim());
    return true;
  }
  turnErrorsDisplayed = new Set();
  input.value = '';
  autosize();
  addMsg('user', text);
  const commandId = newCommandId();
  // Attachments belong to THIS message: stage them under its commandId so a
  // queued message keeps its own files.
  const staged = pendingAttachments.map(a => a.id);
  if (staged.length) {
    try { await window.muse.attachStage(commandId, staged); } catch { /* the turn still runs */ }
    pendingAttachments = [];
    renderAttachmentStrip();
  }
  if (busy) {
    // Queue behind the active run: the queue chip shows the position and
    // offers reorder / run-now (steer) / cancel; the drain loop runs it next.
    try {
      const res = await window.muse.send(text, commandId);
      if (res && !res.ok && !res.queued) addSysNote(userFacingAgentError(res.error), true);
    } catch (e) { reportError(e); }
    return true;
  }
  setBusy(true);
  showThinking(true);
  $('crumb').textContent = t('crumb.working', 'Working…'); wbSetStatus(t('wb.working', 'Working…'));
  refreshStatus();
  try {
    const res = await window.muse.send(text, commandId);
    if (!res || !res.ok) {
      const error = String(res && res.error || 'No response');
      if (!turnErrorsDisplayed.has(error)) {
        turnErrorsDisplayed.add(error);
        addErrorNote(error);
      }
    }
    else if (res.cancelled) addSysNote('task cancelled: partial progress kept');
  } catch (e) { reportError(e); }
  finally {
    showThinking(false); setBusy(false);
    $('crumb').textContent = activeSessionId ? crumbTitle : t('crumb.new', 'New session');
    refreshStatus(); refreshSessions();
  }
  return true;
}

sendBtn.addEventListener('click', submit);

// --- attachment entry points: button, drag & drop, paste ---
const attachBtn = $('btn-attach');
if (attachBtn) attachBtn.addEventListener('click', pickAttachments);

const dropZone = $('mainlog') || $('transcript') || document.body;
if (dropZone) {
  let dragDepth = 0;
  const setDropHint = (on) => dropZone.classList.toggle('drop-hint', on);
  dropZone.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault(); dragDepth++; setDropHint(true);
  });
  dropZone.addEventListener('dragover', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'copy';
  });
  dropZone.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) setDropHint(false); });
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault(); dragDepth = 0; setDropHint(false);
    const files = Array.from(e.dataTransfer && e.dataTransfer.files || []);
    if (files.length) await attachFromFileList(files);
  });
}
window.addEventListener('paste', async (e) => {
  if (!e.clipboardData || !e.clipboardData.files || !e.clipboardData.files.length) return;
  const files = Array.from(e.clipboardData.files);
  if (!files.some(f => /pdf|image/i.test(f.type || '') || /\.(pdf|png|jpe?g|webp|gif|bmp)$/i.test(f.name || ''))) return;
  e.preventDefault();
  await attachFromFileList(files);
});
try { window.muse.attachCapabilities().then(c => { attachModelCaps = c; renderAttachmentStrip(); }).catch(() => {}); } catch { /* optional hint */ }

/* ---------- turn queue chips (queue_after_active) ---------- */
const queueChips = new Map();   // commandId -> {el, pos}
function makeQueueChip(commandId, text) {
  const el = document.createElement('div');
  el.className = 'sysnote action-chip';
  const label = document.createElement('span');
  label.className = 'q-label';
  label.textContent = `queued: ${String(text || '').slice(0, 60)}`;
  const pos = document.createElement('span');
  pos.className = 'q-pos';
  const mkBtn = (title, fn) => {
    const b = document.createElement('button');
    b.className = 'q-btn'; b.textContent = title; b.title = title;
    b.addEventListener('click', fn);
    return b;
  };
  el.append(label, pos,
    mkBtn('↑', () => window.muse.queueMove(commandId, 'up')),
    mkBtn('↓', () => window.muse.queueMove(commandId, 'down')),
    mkBtn('run now', () => window.muse.queueSteer(commandId)),
    mkBtn('×', () => window.muse.queueCancel(commandId)));
  return { el, pos };
}
function renderQueueChips(items) {
  const keep = new Set(items.map(i => i.commandId));
  for (const [id, c] of [...queueChips]) {
    if (!keep.has(id)) { c.el.remove(); queueChips.delete(id); }
  }
  for (const it of items) {
    let c = queueChips.get(it.commandId);
    if (!c) {
      c = makeQueueChip(it.commandId, it.text);
      queueChips.set(it.commandId, c);
      transcript.append(c.el);
      reveal(c.el, 8);
      scrollDown();
    }
    c.pos.textContent = `#${it.position}`;
  }
}
window.muse?.onQueueUpdate?.((state) => renderQueueChips((state && state.items) || []));

/* ---------- dashboards view (live JSON dashboards — queries, not data) ---------- */
let dashboardsViewVisible = false;
let pagesViewVisible = false;
let projectsViewVisible = false;
let selectedDashboardId = null;

const tr = (key, fallback) => (window.MuseI18n && typeof window.MuseI18n.t === 'function')
  ? window.MuseI18n.t(key, fallback) : fallback;
function loadingLine(text) {
  const p = document.createElement('p');
  p.className = 'dash-hint'; p.setAttribute('role', 'status'); p.textContent = text;
  return p;
}
// A failed read says so and offers the one action that can help. Silence and
// a retry button are better than an empty page that looks like a fresh install.
function viewError(message, err, retry) {
  const box = document.createElement('div');
  box.className = 'dash-error'; box.setAttribute('role', 'alert');
  const p = document.createElement('p');
  const detail = err && err.message ? ` ${String(err.message).slice(0, 160)}` : '';
  p.textContent = message + detail;
  const again = document.createElement('button');
  again.type = 'button'; again.className = 'q-btn'; again.textContent = tr('common.retry', 'Try again');
  again.addEventListener('click', retry);
  box.append(p, again);
  return box;
}
async function renderDashboardsView() {
  if (!dashboardsViewVisible || typeof window.muse.dashList !== 'function') return;
  stashChat();
  transcript.replaceChildren();
  const home = document.createElement('section');
  home.id = 'dashboards-home'; home.className = 'dashboards-home';
  const h = document.createElement('h1'); h.textContent = tr('boards.title', 'Boards');
  const hint = document.createElement('p'); hint.className = 'dash-hint';
  hint.textContent = tr('boards.hint', 'Ask Muse to build one (e.g. “create a board of orders by region”). Each chart is a live SQL query: open a board any time to re-run the numbers.');
  home.append(h, hint);
  const loading = document.createElement('p'); loading.className = 'dash-hint';
  loading.textContent = tr('boards.loading', 'Loading your boards…');
  home.append(loading);
  transcript.append(home);
  const scroller = $('mainlog');
  if (scroller) scroller.scrollTop = 0;   // the view is a page — always open at its header

  let list = null, listError = null;
  try { list = await window.muse.dashList(); } catch (err) { listError = err; }
  if (!dashboardsViewVisible) return;
  home.replaceChildren(h, hint);

  if (listError) {
    home.append(viewError(tr('boards.listError', 'Could not read your boards. Your files are untouched.'), listError, () => renderDashboardsView()));
    return;
  }
  if (!list.length) {
    const n = document.createElement('p'); n.className = 'dash-hint';
    n.textContent = tr('boards.empty', 'No boards yet. Ask Muse to build one from your data.');
    home.append(n);
  }
  const listWrap = document.createElement('div'); listWrap.className = 'dash-list';
  for (const d of list) {
    const item = document.createElement('div');
    item.className = 'dash-item' + (d.id === selectedDashboardId ? ' active' : '');
    const open = document.createElement('button');
    open.type = 'button'; open.className = 'dash-open';
    open.setAttribute('aria-current', d.id === selectedDashboardId ? 'true' : 'false');
    const t = document.createElement('strong'); t.textContent = d.title;
    const s = document.createElement('small');
    s.textContent = d.description || `${d.charts} chart${d.charts === 1 ? '' : 's'}`;
    open.append(t, s);
    open.addEventListener('click', () => { selectedDashboardId = d.id; renderDashboardsView(); });
    const del = document.createElement('button'); del.type = 'button'; del.className = 'btn-ghost dash-del'; del.textContent = tr('boards.remove', 'Remove');
    del.setAttribute('aria-label', tr('boards.removeAria', 'Remove board') + ` “${d.title}”`);
    del.addEventListener('click', guarded(async () => {
      if (!window.confirm(`Delete “${d.title}”?`)) return;
      await window.muse.dashDelete(d.id);
      if (selectedDashboardId === d.id) selectedDashboardId = null;
      renderDashboardsView();
    }));
    item.append(open, del);
    listWrap.append(item);
  }
  home.append(listWrap);
  const view = document.createElement('div');
  view.id = 'dash-view';
  home.append(view);
  if (selectedDashboardId) {
    view.appendChild(loadingLine(tr('boards.loadingOne', 'Running this board’s queries…')));
    try {
      const data = await window.muse.dashData(selectedDashboardId);
      if (!dashboardsViewVisible || !view.isConnected) return;
      view.replaceChildren();
      if (data && data.ok && typeof window.MuseCharts !== 'undefined') {
        const datasets = {};
        for (const c of data.charts || []) datasets[c.chartId] = c;
        window.MuseCharts.renderDashboard(view, data.dashboard, datasets);
      } else {
        view.append(viewError(tr('boards.unavailable', 'This board could not be opened.'), null, () => renderDashboardsView()));
      }
    } catch (err) {
      view.replaceChildren();
      view.append(viewError(tr('boards.dataError', 'Could not run this board’s queries.'), err, () => renderDashboardsView()));
    }
  }
}
function openDashboardView(id) {
  selectedDashboardId = id || null;
  dashboardsViewVisible = true;
  setNav('dashboards');
  renderDashboardsView();
}
// The visual pages registry, the dashboards pattern: every rendered page
// listed across sessions with its own preview (the first contact sheet).
// "remove" only forgets the entry; the files stay in the project.
async function renderPagesView() {
  if (!pagesViewVisible || typeof window.muse.visPages !== 'function') return;
  stashChat();
  transcript.replaceChildren();
  const home = document.createElement('section');
  home.id = 'pages-home'; home.className = 'dashboards-home';
  const h = document.createElement('h1'); h.textContent = tr('pages.title', 'Pages');
  const hint = document.createElement('p'); hint.className = 'dash-hint';
  hint.textContent = tr('pages.hint', 'Self-contained HTML pages Muse rendered: diagrams, reviews, recaps. Each lives in its project beside its .src.html source; re-render the source to revise it.');
  home.append(h, hint);
  const loading = document.createElement('p'); loading.className = 'dash-hint';
  loading.textContent = tr('pages.loading', 'Loading your pages…');
  home.append(loading);
  transcript.append(home);
  const scroller = $('mainlog');
  if (scroller) scroller.scrollTop = 0;   // the view is a page — always open at its header

  let list = null, listError = null;
  try { list = await window.muse.visPages(); } catch (err) { listError = err; }
  if (!pagesViewVisible) return;
  home.replaceChildren(h, hint);
  if (listError) {
    home.append(viewError(tr('pages.listError', 'Could not read your pages. Your files are untouched.'), listError, () => renderPagesView()));
    return;
  }
  if (!list.length) {
    const n = document.createElement('p'); n.className = 'dash-hint';
    n.textContent = tr('pages.empty', 'No pages yet. Ask Muse for a diagram, comparison, or review.');
    home.append(n);
  }
  const grid = document.createElement('div'); grid.className = 'pages-grid';
  for (const p of list) {
    const card = document.createElement('div'); card.className = 'page-card';
    const title = p.title || (String(p.path || '').split(/[\\/]/).pop() || 'page');
    const openBtn = document.createElement('button');
    openBtn.type = 'button'; openBtn.className = 'page-open';
    openBtn.addEventListener('click', () => openVisualInApp(p.path));
    const thumb = document.createElement('span'); thumb.className = 'page-thumb';
    const img = document.createElement('img');
    img.alt = ''; img.loading = 'lazy';
    img.addEventListener('error', () => { thumb.classList.add('missing'); thumb.textContent = tr('pages.noPreview', 'Preview unavailable — open the page to see it.'); });
    thumb.append(img);
    if (typeof window.muse.visPageThumb === 'function') {
      window.muse.visPageThumb(p.id).then(t => {
        if (t && t.ok && t.data) img.src = t.data;
        else { thumb.classList.add('missing'); thumb.textContent = tr('pages.noPreview', 'Preview unavailable — open the page to see it.'); }
      }).catch(() => { thumb.classList.add('missing'); thumb.textContent = tr('pages.noPreview', 'Preview unavailable — open the page to see it.'); });
    } else {
      thumb.classList.add('missing'); thumb.textContent = tr('pages.noPreview', 'Preview unavailable — open the page to see it.');
    }
    const t = document.createElement('strong'); t.textContent = title;
    const s = document.createElement('small');
    s.textContent = [p.report, p.check && !String(p.check).startsWith('skipped') ? String(p.check) : '', p.project]
      .filter(Boolean).join(' · ');
    openBtn.append(thumb, t, s);
    const row = document.createElement('div'); row.className = 'page-actions';
    const folderBtn = document.createElement('button'); folderBtn.type = 'button'; folderBtn.className = 'q-btn'; folderBtn.textContent = tr('pages.folder', 'Show folder');
    folderBtn.addEventListener('click', () => window.muse?.visualReveal?.(p.path));
    const forget = document.createElement('button'); forget.type = 'button'; forget.className = 'q-btn'; forget.textContent = tr('pages.remove', 'Remove');
    forget.addEventListener('click', guarded(async () => {
      if (!window.confirm(`Remove “${title}” from the list? The files stay on disk.`)) return;
      await window.muse.visPageForget(p.id);
      renderPagesView();
    }));
    row.append(folderBtn, forget);
    card.append(openBtn, row);
    grid.append(card);
  }
  home.append(grid);
}
function openPagesView() {
  pagesViewVisible = true;
  setNav('pages');
  renderPagesView();
}
// The review gate (PaperOrchestra port): what the reviewer scored and what
// it wants fixed - a compact line in the transcript, not a wall of text.
// The citation store: what the answer is actually based on.
function addSourcesChip(result) {
  const el = document.createElement('div');
  el.className = 'sysnote action-chip';
  const label = document.createElement('span');
  label.className = 'q-label';
  const m = /\((\d+)\)/.exec(String(result.text || ''));
  const count = m ? m[1] : '';
  label.textContent = count ? `sources recorded: ${count} cited paper${count === '1' ? '' : 's'}` : 'sources recorded';
  el.append(label);
  transcript.append(el);
  reveal(el, 8);
  scrollDown();
}
function addCritiqueChip(result) {
  const el = document.createElement('div');
  el.className = 'sysnote action-chip';
  const label = document.createElement('span');
  label.className = 'q-label';
  const score = typeof result.score === 'number' ? `${result.score}/10` : 'scored';
  const fixes = Array.isArray(result.fixes) ? result.fixes.length : 0;
  const weak = Array.isArray(result.weaknesses) ? result.weaknesses.length : 0;
  const round = typeof result.version === 'number' ? ` v${result.version}` : '';
  label.textContent = `review ${score}${round}: ${result.verdict || 'see the fixes'}${fixes ? ` - ${fixes} fix${fixes === 1 ? '' : 'es'}` : ''}${weak ? `, ${weak} weakness${weak === 1 ? '' : 'es'}` : ''}`;
  el.append(label);
  transcript.append(el);
  reveal(el, 8);
  scrollDown();
}
function addDashboardChip(result) {
  const el = document.createElement('div');
  el.className = 'sysnote action-chip';
  const label = document.createElement('span');
  label.className = 'q-label';
  label.textContent = `dashboard created: ${result.title || result.id}`;
  const btn = document.createElement('button');
  btn.className = 'q-btn';
  btn.textContent = 'open';
  btn.addEventListener('click', () => openDashboardView(result.id));
  el.append(main, btn);
  transcript.append(el);
  reveal(el, 8);
  scrollDown();
}
// The visual_render artifact, like a dashboard chip: what the page says, what
// the render checked, and its first contact sheet as the preview.
// Visual pages open INSIDE the app: the chat shows them live and this overlay
// is an in-app viewer. Nothing here hands a page to an external browser.
// The page stays in an opaque-origin sandbox, but is presented as an inline
// artifact, not a mini browser. A tiny height reporter lets the host remove
// the nested scrollbar while keeping page JS isolated from Muse and the net.
const VISUAL_PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'";
function withPageCsp(html, inlineArtifact = false) {
  const resize = inlineArtifact ? `<script>(function(){const send=()=>parent.postMessage({type:'muse-visual-height',height:Math.ceil(Math.max(document.documentElement.scrollHeight,document.body?.scrollHeight||0))},'*');new ResizeObserver(send).observe(document.documentElement);if(document.body)new ResizeObserver(send).observe(document.body);addEventListener('load',send);setTimeout(send,80);setTimeout(send,500);})();<\/script>` : '';
  const meta = `<meta http-equiv="Content-Security-Policy" content="${VISUAL_PAGE_CSP}">`;
  const source = String(html || '');
  const head = /<head[^>]*>/i.exec(source);
  const secured = head ? source.slice(0, head.index + head[0].length) + meta + source.slice(head.index + head[0].length) : meta + source;
  if (!resize) return secured;
  return secured.includes('</body>') ? secured.replace(/<\/body>/i, `${resize}</body>`) : secured + resize;
}
function visualDocumentUrl(html) {
  return URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
}
function setVisualArtifactFrame(frame, html, inlineArtifact = true) {
  const url = visualDocumentUrl(withPageCsp(html, inlineArtifact));
  frame.addEventListener('load', () => URL.revokeObjectURL(url), { once: true });
  frame.src = url;
  if (!frame._visualHeightListener) {
    frame._visualHeightListener = (event) => {
      if (event.source !== frame.contentWindow || event.data?.type !== 'muse-visual-height') return;
      const height = Number(event.data.height);
      if (Number.isFinite(height)) frame.style.height = `${Math.max(160, Math.min(4000, height))}px`;
    };
    window.addEventListener('message', frame._visualHeightListener);
  }
}

function openVisualInApp(pathStr) {
  const r = window.muse?.visualRead?.(pathStr);
  if (!r || typeof r.then !== 'function') { addSysNote('visual pages cannot be shown in this window', true); return; }
  r.then((res) => {
    if (!res || !res.ok || typeof res.html !== 'string') { addSysNote(`visual page could not be shown: ${String((res && res.error) || 'unknown')}`, true); return; }
    let ov = document.getElementById('visual-overlay');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'visual-overlay';
      ov.tabIndex = -1;
      const head = document.createElement('div');
      head.className = 'visual-overlay-head';
      const title = document.createElement('span');
      title.className = 'q-label';
      title.id = 'visual-overlay-title';
      const close = document.createElement('button');
      close.className = 'q-btn';
      close.textContent = 'close';
      close.addEventListener('click', () => ov.remove());
      head.append(title, close);
      const wrap = document.createElement('div');
      wrap.className = 'visual-overlay-frame';
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts');  // opaque origin: no reach back into the app
      frame.title = 'visual page';
      wrap.append(frame);
      ov.append(head, wrap);
      ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') ov.remove(); });
      document.body.append(ov);
      ov._frame = frame;
    }
    ov.querySelector('#visual-overlay-title').textContent = String(pathStr || '').split(/[\\/]/).pop();
    setVisualArtifactFrame(ov._frame, res.html, false);
    ov.focus();
  });
}

function addVisualPageChip(result) {
  const el = document.createElement('section');
  el.className = 'sysnote action-chip visual-page';
  el.setAttribute('aria-label', 'Interactive visual artifact');
  const head = document.createElement('header');
  head.className = 'visual-artifact-head';
  const label = document.createElement('span');
  label.className = 'q-label';
  const name = String(result.path || '').split(/[\\/]/).pop();
  const facts = [];
  if (result.report) facts.push(String(result.report).replace(/^Page:\s*/, ''));
  if (result.check === 'passed') facts.push('render checked');
  else if (result.check && !String(result.check).startsWith('skipped')) facts.push(String(result.check));
  label.textContent = `${name}${facts.length ? ' · ' + facts.join(' · ') : ''}`;
  const folderBtn = document.createElement('button');
  folderBtn.className = 'q-btn';
  folderBtn.textContent = 'folder';
  folderBtn.setAttribute('aria-label', `Show ${name} in its folder`);
  folderBtn.addEventListener('click', async () => {
    const r = await window.muse?.visualReveal?.(result.path);
    if (r && !r.ok) addSysNote(`could not reveal the page folder: ${String(r.error || 'unknown')}`, true);
  });
  head.append(label, folderBtn);
  const frameWrap = document.createElement('div');
  frameWrap.className = 'visual-frame';
  const frame = document.createElement('iframe');
  frame.className = 'visual-embed';
  frame.setAttribute('sandbox', 'allow-scripts');  // page JS stays away from Muse and keeps an opaque origin
  frame.setAttribute('scrolling', 'no');
  frame.title = `Interactive visual artifact: ${name}`;
  frame.width = '100%';
  frame.height = '320';
  frameWrap.append(frame);
  el.append(head, frameWrap);
  const sheet = (result.images || [])[0];
  Promise.resolve(window.muse?.visualRead?.(result.path)).then((r) => {
    if (r && r.ok && typeof r.html === 'string') { setVisualArtifactFrame(frame, r.html); return; }
    if (sheet && sheet.data) {
      const img = document.createElement('img');
      img.src = `data:${sheet.mimeType || 'image/png'};base64,${sheet.data}`;
      img.alt = `Static preview of ${name}; interactive version could not be loaded`;
      frameWrap.replaceChildren(img);
    } else {
      const error = document.createElement('p');
      error.className = 'visual-artifact-error';
      error.setAttribute('role', 'status');
      error.textContent = `The visual artifact could not be loaded${r?.error ? `: ${String(r.error)}` : '.'}`;
      frameWrap.replaceChildren(error);
    }
  }).catch((error) => {
    const note = document.createElement('p');
    note.className = 'visual-artifact-error';
    note.setAttribute('role', 'status');
    note.textContent = `The visual artifact could not be loaded: ${String(error?.message || error)}`;
    frameWrap.replaceChildren(note);
  });
  transcript.append(el);
  reveal(el, 8);
  scrollDown();
}
async function addSqliteDataSource() {
  if (typeof window.muse.datasourcesAddSqlite !== 'function') return;
  try {
    const res = await window.muse.datasourcesAddSqlite();
    if (!res || res.cancelled) return;
    if (!res.ok) { addSysNote('data source could not be registered: ' + String(res.error || 'unknown error'), true); return; }
    addSysNote(`data source registered: ${res.connection.name}${res.healthy ? ' : ready' : ' : warning: ' + String(res.error || 'could not open')}`, !res.healthy, 'mem');
  } catch (e) { reportError(e); }
}

/* ---------- answer-style profile (vibe calibration) ---------- */
// The human-readable summary of what the scan learned, so the click has a
// visible outcome instead of a spinner that vanishes.
function voiceSummaryText(res) {
  if (!res || !res.ok) return `could not learn from local chats: ${String(res && res.error || 'no conversation history found')}`;
  const parts = [`learned from ${res.messages.toLocaleString ? res.messages.toLocaleString() : res.messages} local messages`];
  const roots = (res.roots || []).map(r => r.kind).filter(Boolean);
  if (roots.length) parts.push(`(${roots.join(', ')})`);
  const liked = res.liked || {};
  if (liked.count) parts.push(`· ${liked.count} answers you accepted most`);
  const rules = (liked.rules || []).length;
  if (rules) parts.push(`· ${rules} new rule${rules === 1 ? '' : 's'}`);
  return parts.join(' ');
}
function setLearnStyleStatus(text, busy) {
  const status = $('learn-style-status');
  if (!status) return;
  status.textContent = text || '';
  status.classList.toggle('busy', !!busy);
  const button = $('btn-learn-style');
  if (button) button.setAttribute('aria-busy', busy ? 'true' : 'false');
}
// Keep the rail honest about what is currently known.
async function refreshVoiceStatus() {
  try {
    const st = await window.muse.voiceStatus();
    if (!st || !st.calibrated) { setLearnStyleStatus('Learns from your chats', false); return; }
    const liked = st.liked && st.liked.count ? ` · ${st.liked.count} liked` : '';
    const when = st.calibrated_at ? relativeStamp(st.calibrated_at) : '';
    setLearnStyleStatus(`${st.messages.toLocaleString ? st.messages.toLocaleString() : st.messages} messages${liked}${when ? ' · ' + when : ''}`, false);
  } catch { setLearnStyleStatus('not learned yet', false); }
}
function relativeStamp(iso) {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return '';
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}
// THE option: read every local chat on this machine, learn the style, and
// learn specifically which answers the user liked — then apply it.
async function learnMyStyle() {
  const button = $('btn-learn-style');
  const label = $('learn-style-label');
  if (button && button.getAttribute('aria-busy') === 'true') return;
  if (button) { button.setAttribute('aria-busy', 'true'); button.disabled = true; }
  if (label) label.textContent = 'Reading local chats…';
  setLearnStyleStatus('reading every local AI chat on this machine…', true);
  try {
    const res = await window.muse.voiceCalibrate();
    const summary = voiceSummaryText(res);
    if (res && res.ok) {
      setLearnStyleStatus(`${res.messages} messages${res.liked && res.liked.count ? ' · ' + res.liked.count + ' liked' : ''}`, false);
      const likedRules = (res.liked && res.liked.rules) || [];
      addMsg('assistant', [
        `**Learned your style from ${res.messages.toLocaleString ? res.messages.toLocaleString() : res.messages} local messages.**`,
        '',
        likedRules.length
          ? `Your most-liked answers (${res.liked.count} accepted answers compared against the rest):\n\n${likedRules.map(r => '- ' + r).join('\n')}`
          : (res.liked && res.liked.note ? res.liked.note : 'Your accepted answers look like your usual style: nothing to change yet.'),
        '',
        'Muse now answers in that shape. Grade any answer with the thumbs to sharpen it further.',
      ].join('\n'));
    } else {
      setLearnStyleStatus('nothing to learn from yet', false);
      addSysNote(summary, true, 'mem');
    }
  } catch (e) {
    setLearnStyleStatus('the scan failed', false);
    reportError(e);
  } finally {
    if (button) { button.removeAttribute('aria-busy'); button.disabled = false; }
    if (label) label.textContent = 'Learn my style';
  }
}
async function showVoiceProfile() {
  try {
    const st = await window.muse.voiceStatus();
    if (!st || !st.calibrated) {
      addSysNote('no answer-style profile yet: press “Learn my style” in the sidebar to read every local AI chat on this machine', false, 'mem');
      return;
    }
    const rules = (st.guide || '').split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2));
    const liked = st.liked && st.liked.count ? ` · ${st.liked.count} answers you accepted most` : '';
    addMsg('assistant', `**Answer-style profile**: learned locally from ${st.messages} messages in your previous AI conversations${liked} (style metrics only, no content kept).\n\n${rules.map(r => '- ' + r).join('\n')}`);
  } catch (e) { reportError(e); }
}
// The learned rules, grouped by where they came from, each removable.
const STYLE_SOURCES = [
  ['chats', 'From your AI chats on this computer'],
  ['accepted', 'From answers you accepted'],
  ['graded', 'From your thumbs up and down in Muse'],
];
function renderStyleRules(data) {
  const list = $('style-rules-list'); list.replaceChildren();
  const rules = (data && data.rules) || [];
  const removed = (data && data.removed) || 0;
  const restore = $('style-rules-restore');
  restore.hidden = !removed;
  restore.textContent = `Bring back ${removed} removed rule${removed === 1 ? '' : 's'}`;
  if (!rules.length) {
    const p = document.createElement('p'); p.className = 'style-rules-empty';
    p.textContent = removed ? 'Every rule is removed, so Muse answers in its default style.' : 'No rules yet. Press Learn again to read the AI chats on this computer.';
    list.append(p); return;
  }
  for (const [source, heading] of STYLE_SOURCES) {
    const group = rules.filter(r => r.source === source);
    if (!group.length) continue;
    const h = document.createElement('h3'); h.textContent = heading;
    const ul = document.createElement('ul'); ul.className = 'style-rules';
    for (const rule of group) {
      const li = document.createElement('li');
      const text = document.createElement('span'); text.textContent = rule.text;
      const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove rule: ${rule.text}`);
      remove.addEventListener('click', guarded(async () => {
        remove.disabled = true;
        const res = await window.muse.voiceRemoveRule(rule.text);
        if (!res || !res.ok) { $('style-rules-error').textContent = res && res.error || 'Could not remove the rule'; remove.disabled = false; return; }
        $('style-rules-error').textContent = '';
        renderStyleRules(res);
        $('style-rules-close').focus();
      }));
      li.append(text, remove); ul.append(li);
    }
    list.append(h, ul);
  }
}
// Settings > Memory embeddings: the English model that ships with Muse, or
// the multilingual one, downloaded on request and verified before use.
const MEMORY_MODEL_DETAIL = {
  'bge-small-en-v1.5': 'Built in. Best for English.',
  'multilingual-e5-small': 'Hindi, Telugu, Chinese, Spanish and about 100 more languages, including questions in one language about notes in another.',
};
let memoryModelProgressOff = null;
async function renderMemoryModels() {
  const box = $('memory-models'); const status = $('memory-models-status');
  if (!box || !window.muse.localMemoryModels) return;
  let info;
  try { info = await window.muse.localMemoryModels(); } catch { return; }
  if (!info || !info.ok) return;
  box.replaceChildren();
  status.textContent = info.remote ? 'Memory uses the provider set below. Clear the Embeddings URL to use one of these instead.' : '';
  for (const m of info.models) {
    const row = document.createElement('div'); row.className = 'memory-model' + (m.id === info.active ? ' is-active' : '');
    const words = document.createElement('div'); words.className = 'memory-model-words';
    const name = document.createElement('strong'); name.textContent = m.label;
    const detail = document.createElement('span'); detail.textContent = MEMORY_MODEL_DETAIL[m.id] || '';
    words.append(name, detail);
    const action = document.createElement('div'); action.className = 'memory-model-action';
    if (m.id === info.active) {
      const tag = document.createElement('span'); tag.className = 'memory-model-tag'; tag.textContent = 'In use'; action.append(tag);
    } else if (m.installed) {
      const use = document.createElement('button'); use.type = 'button'; use.className = 'btn-ghost'; use.textContent = 'Use';
      use.setAttribute('aria-label', `Use the ${m.label} memory model`);
      use.disabled = !!info.remote;
      use.addEventListener('click', guarded(async () => {
        use.disabled = true; status.textContent = 'Switching. Muse re-indexes your memories in the background.';
        const res = await window.muse.saveSettings({ embed_local_model: m.id });
        if (!res || !res.ok) { status.textContent = `Could not switch: ${res && res.error || 'unknown error'}`; use.disabled = false; return; }
        status.textContent = `Memory now uses the ${m.label} model. Existing memories are re-indexed in the background.`;
        await renderMemoryModels();
      }));
      action.append(use);
    } else {
      const get = document.createElement('button'); get.type = 'button'; get.className = 'btn-ghost'; get.textContent = `Download ${m.sizeMB} MB`;
      get.setAttribute('aria-label', `Download the ${m.label} memory model, ${m.sizeMB} MB`);
      get.addEventListener('click', guarded(async () => {
        const bar = document.createElement('progress'); bar.max = 100; bar.value = 0; bar.setAttribute('aria-label', `Downloading ${m.label} model`);
        const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn-ghost'; cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => { void window.muse.cancelMemoryModelDownload(); });
        action.replaceChildren(bar, cancel);
        status.textContent = 'Downloading. Each file is checked against its published checksum before use.';
        memoryModelProgressOff?.();
        memoryModelProgressOff = window.muse.onMemoryModelProgress(p => {
          if (p.id !== m.id) return;
          const pct = Math.min(100, Math.round(p.done / p.total * 100));
          bar.value = pct; status.textContent = `Downloading ${pct}%`;
        });
        const res = await window.muse.downloadMemoryModel(m.id);
        memoryModelProgressOff?.(); memoryModelProgressOff = null;
        if (!res || !res.ok) { status.textContent = `Download stopped: ${res && res.error || 'unknown error'}`; await renderMemoryModels(); return; }
        status.textContent = 'Downloaded and verified. Press Use to switch memory to it.';
        await renderMemoryModels();
        status.textContent = 'Downloaded and verified. Press Use to switch memory to it.';
      }));
      action.append(get);
    }
    row.append(words, action); box.append(row);
  }
}

async function openStyleRules() {
  $('style-rules-error').textContent = '';
  renderStyleRules(await window.muse.voiceRules());
  const dlg = $('style-rules');
  if (!dlg.open) dlg.showModal();
}
$('btn-style-rules')?.addEventListener('click', guarded(openStyleRules));
$('style-rules-close')?.addEventListener('click', () => $('style-rules').close());
$('style-rules-restore')?.addEventListener('click', guarded(async () => { renderStyleRules(await window.muse.voiceRestoreRules()); }));
$('style-rules-relearn')?.addEventListener('click', guarded(async () => {
  const b = $('style-rules-relearn'); b.disabled = true; b.textContent = 'Reading your chats…';
  try { await learnMyStyle(); renderStyleRules(await window.muse.voiceRules()); }
  finally { b.disabled = false; b.textContent = 'Learn again'; }
}));

async function recalibrateVoice() {
  try {
    const res = await window.muse.voiceCalibrate();
    addSysNote(res && res.ok
      ? `answer style relearned from ${res.messages} local messages${res.liked && res.liked.count ? `: ${res.liked.count} answers you accepted most shaped the rules` : ''}`
      : `could not learn from local chats: ${String(res && res.error || 'no conversation history found')}`, !(res && res.ok), 'mem');
    await refreshVoiceStatus();
  } catch (e) { reportError(e); }
}
async function showAnswerFeedback() {
  try {
    const s = await window.muse.feedbackSummary();
    if (!s || !s.total) { addSysNote('no answers graded yet: use 👍 / 👎 under an answer, or /good and /bad', false, 'mem'); return; }
    const lines = [`**Answer feedback**: ${s.liked} liked · ${s.disliked} disliked`, ''];
    for (const m of s.markers || []) {
      const t = m.traits || {};
      lines.push(`${m.rating === 1 ? '👍 liked' : '👎 disliked'} · ${t.length}, ${t.shape}, ${t.stance} · ${m.words} words`);
    }
    addMsg('assistant', lines.join('\n'));
  } catch (e) { reportError(e); }
}
async function resetAnswerFeedback() {
  try {
    await window.muse.feedbackReset();
    addSysNote('answer feedback cleared: the adaptive style rules were removed', false, 'mem');
  } catch (e) { reportError(e); }
}
async function resetVoiceProfile() {
  try {
    await window.muse.voiceReset();
    addSysNote('answer-style profile reset: Muse uses its default voice', false, 'mem');
  } catch (e) { reportError(e); }
}

/* ---------- run checkpoint undo chip ---------- */
function addUndoChip(checkpoint) {
  // A turn that changed files says so on its own row, with the file names
  // and one action: a card, not a chat bubble.
  const el = document.createElement('div');
  el.className = 'files-changed';
  const main = document.createElement('div');
  main.className = 'fc-main';
  const n = checkpoint.files.length;
  const title = document.createElement('div');
  title.className = 'fc-title';
  title.textContent = `${n} file${n === 1 ? '' : 's'} changed`;
  const list = document.createElement('div');
  list.className = 'fc-list';
  list.textContent = checkpoint.files.slice(0, 3).join(' · ') + (n > 3 ? ` +${n - 3} more` : '');
  main.append(title, list);
  const btn = document.createElement('button');
  btn.textContent = 'Undo';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const res = await window.muse.checkpointUndo(checkpoint.runId);
      if (res && res.ok) {
        title.textContent = `undo: ${res.restored.length} restored${res.skipped.length ? `, ${res.skipped.length} left as is (changed since)` : ''}`;
        list.textContent = '';
        btn.remove();
      } else {
        title.textContent = `undo failed: ${String(res && res.error || 'unknown error')}`;
        btn.disabled = false;
      }
    } catch (e) { btn.disabled = false; reportError(e); }
  });
  el.append(main, btn);
  transcript.append(el);
  reveal(el, 8);
  scrollDown();
}
input.addEventListener('keydown', (e) => {
  if (slashKeydown(e)) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && (prefs.enter || e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    submit();
  }
});
function autosize() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 160) + 'px';
}
input.addEventListener('input', autosize);
input.addEventListener('input', () => { void updateSlashMenu(); });
input.addEventListener('blur', () => { setTimeout(() => { if (!$('slash-menu').contains(document.activeElement)) closeSlashMenu(); }, 120); });

/* ---------- sidebar sessions ---------- */

async function refreshSessions() {
  try { sessionCache = await window.muse.listSessions(); renderSessions(); if(window.muse.listProjects)renderProjects(); if(projectHomeVisible)renderProjectHome(); }
  catch (e) { $('sessions-empty').textContent = `History unavailable: ${e.message || e}`; $('sessions-empty').style.display = 'block'; }
}
// Relative time, the way a workspace shell reports recency:
//  just now · 15m · 3h · 2d · 5w · 3mo · 2y
function relTime(ts) {
  if (!ts) return '';
  const then = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(then)) return '';
  const secs = Math.max(0, (Date.now() - then) / 1000);
  if (secs < 60) return 'now';
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h`;
  if (secs < 604800) return `${Math.floor(secs / 86400)}d`;
  if (secs < 2629800) return `${Math.floor(secs / 604800)}w`;
  if (secs < 31557600) return `${Math.floor(secs / 2629800)}mo`;
  return `${Math.floor(secs / 31557600)}y`;
}

function relTimeOf(session) {
  if (!session) return '';
  return relTime(session.updatedAt || session.created || session.mtime || 0);
}

function renderSessions() {
  scheduleHeatmap();
  const query = $('session-search').value.trim().toLowerCase();
  const list = sessionCache.filter(s => (s.projectId || null) === activeProjectId && (s.title || 'Untitled').toLowerCase().includes(query) && ($('session-filter').value !== 'active' || s.id === activeSessionId));
  const wrap = $('sessions-list'); wrap.replaceChildren();
  $('sessions-empty').style.display = list.length ? 'none' : 'block';
  $('sessions-empty').textContent = sessionCache.length ? t('sidebar.noMatch', 'No matching sessions.') : t('sidebar.empty', 'No saved sessions yet. Complete a task to keep it here.');
  for (const s of list) {
    const li = document.createElement('div'); li.className = 'sess' + (s.id === activeSessionId ? ' active' : '');
    const t = document.createElement('button'); t.className = 't'; t.textContent = s.title || 'Untitled';
    t.title = `${s.title || 'Untitled'}: ${s.turns || 0} turn(s)`;
    if (s.id === activeSessionId) t.setAttribute('aria-current', 'true');
    t.addEventListener('click', () => { closeMobileHistory(); loadSession(s); });
    const m = document.createElement('span'); m.className = 'when'; m.textContent = relTimeOf(s);
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '×'; x.setAttribute('aria-label', `Delete ${s.title || 'Untitled'}`);
    x.addEventListener('click', guarded(async () => {
      if (busy || loadingSession || currentApproval) return;
      if (!window.confirm(`Delete “${s.title || 'Untitled'}”? This removes its saved history and cannot be undone.`)) return;
      loadingSession = true; setBusy(false);
      try {
        const res = await window.muse.deleteSession(s.id);
        if (!res || !res.ok) throw new Error(res && res.error || 'Session could not be deleted');
        if (activeSessionId === s.id) { activeSessionId = null; resetTranscript(); $('crumb').textContent = 'New session'; }
      } finally { loadingSession = false; setBusy(false); }
      await refreshSessions();
    }));
    li.append(t, m, x); wrap.append(li);
  }
}
async function loadSession(s) {
  if (busy || loadingSession || currentApproval) return;
  loadingSession = true; restoredEvents = []; setBusy(false);
  try {
    const res = await window.muse.loadSession(s.id);
    if (!res || !res.ok) throw new Error(res && res.error || 'Session could not be loaded');
    projectHomeVisible = false; showThinking(false); subagentUI?.reset(); openCards.clear(); transcript.replaceChildren(); transcriptMessages = [];
    const events = restoredEvents; loadingSession = false;
    events.forEach(handleAgentEvent); renderEmpty();
    activeSessionId = s.id; crumbTitle = res.title || 'Session'; $('crumb').textContent = crumbTitle; wbCounters = { msgs: 0, tools: 0 }; sessionUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, approximate: false }; sessionToolErrors = 0; wbUpdateDetails(); wbEvent(`Opened "${crumbTitle}"`); clearRunLedger(); void loadRunLedger(); await refreshProject(); renderSessions();
  } catch (e) { reportError(e); }
  finally { loadingSession = false; restoredEvents = []; setBusy(false); }
}
async function newSession() {
  if (busy || loadingSession || currentApproval) return;
  projectHomeVisible = false; loadingSession = true; setBusy(false);
  try {
    const res = await window.muse.reset();
    if (!res || !res.ok) throw new Error(res && res.error || 'Session reset failed');
    activeSessionId = null; crumbTitle = 'New session';
    wbCounters = { msgs: 0, tools: 0 }; sessionUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, approximate: false }; sessionToolErrors = 0; wbUpdateDetails(); wbEvent('New session'); clearRunLedger();
    input.value = ''; resetTranscript(); $('crumb').textContent = crumbTitle;
    await refreshProject(); await refreshSessions();
  } catch (e) { reportError(e); }
  finally { loadingSession = false; setBusy(false); }
}
$('btn-new').addEventListener('click', () => { closeMobileHistory(); newSession(); });
$('session-search').addEventListener('input', renderSessions);
$('session-filter').addEventListener('change', renderSessions);
window.muse?.onSessionReset(() => { if (!loadingSession && !busy && !currentApproval) { activeSessionId = null; resetTranscript(); } });

/* ---------- status: pips + tags ---------- */

let statusCache = null;
let statusMem = null;

/* ---------- system status strip: live run state, never decoration ---------- */
const STRIP_MODES = { ask: 'Ask', accept_edits: 'Edits', auto: 'Auto', plan: 'Plan' };
function setStrip(id, text, title) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.title = title || text;
}
function updateStatusStrip() {
  const runCell = $('strip-run')?.parentElement;
  const apprCell = $('strip-approvals')?.parentElement;
  if (runCell) runCell.classList.toggle('is-running', !!busy);
  setStrip('strip-run', busy ? 'Running' : currentApproval ? 'On hold' : 'Ready');
  if (statusCache) {
    const llm = statusCache.llm || {};
    setStrip('strip-model', llm.model || 'no model', `${llm.base_url || ''} · ${llm.model || ''}`);
    const mode = statusCache.sentinel?.mode || 'ask';
    setStrip('strip-mode', STRIP_MODES[mode] || mode);
  }
  if (apprCell) apprCell.classList.toggle('is-waiting', !!currentApproval);
  setStrip('strip-approvals',
    currentApproval ? (currentApproval.tool === 'shell' ? 'Command' : 'Tool call') : 'None',
    currentApproval ? `Approval required: ${currentApproval.tool}` : 'No approvals waiting');
  if (statusMem) setStrip('strip-memory', statusMem.enabled ? (statusMem.ready ? 'Ready' : 'Starting') : 'Off');
  const project = projectCache.find((p) => p.id === activeProjectId);
  setStrip('strip-project', project ? project.name : 'No folder');
}

async function refreshStatus() {
  try {
  const revision = modelRevision;
  const cfg = await window.muse.getConfig();
  if (revision !== modelRevision) return;
  statusCache = cfg;
  modelUI?.sync(cfg.llm || {});
  $('tag-model').textContent = cfg.llm.model || 'no model';
  const mm = $('menubar-model'); if (mm) mm.textContent = cfg.llm.model || 'no model';
  $('tag-sentinel').textContent = `Safety: ${cfg.sentinel.mode}`;
  $('stat-permissions').textContent = cfg.sentinel.mode === 'accept_edits' ? 'Edits' : cfg.sentinel.mode === 'auto' ? 'Auto' : cfg.sentinel.mode === 'plan' ? 'Plan' : 'Ask';
  $('mode-safety-note').textContent = cfg.sentinel.mode === 'auto' ? 'Muse works without asking. Risky commands still ask first.' : cfg.sentinel.mode === 'plan' ? 'Muse only reads and plans. It will not change anything.' : cfg.sentinel.mode === 'accept_edits' ? 'Muse edits files in your folder without asking. Commands still ask.' : 'Muse asks before it changes anything.';
  $('pip-llm').classList.toggle('on', true);
  $('pip-llm').classList.toggle('blink', busy);
  $('pip-llm').title = `${cfg.llm.base_url} · ${cfg.llm.model}${cfg.llm.has_key ? '' : ' · NO KEY'}`;
  $('pip-sent').classList.toggle('on', cfg.sentinel.mode === 'ask');
  const mt = $('mode-toggle');
  if (mt) {
    const m = MODES.includes(cfg.sentinel.mode) ? cfg.sentinel.mode : 'ask';
    mt.classList.toggle('on', m !== 'ask');
    mt.setAttribute('aria-pressed', String(m !== 'ask'));
    $('mode-label').textContent = MODE_LABELS[m] || m;
    mt.title = MODE_TIPS[m] || 'Click to cycle permission modes';
  }
  $('tag-model').title = `${cfg.llm.base_url}${cfg.llm.has_key ? '' : ' · NO KEY'}`;
  // memory pip: real layer status (enabled + attached), not session count
  try {
    const ms = await window.muse.memoryStatus();
    statusMem = ms;
    const on = !!(ms && ms.enabled && ms.ready);
    $('pip-mem').classList.toggle('on', on);
    $('pip-mem').title = ms && ms.enabled
      ? `memory ${ms.ready ? 'ready' : 'starting'}${ms.project_id ? ' · project ' + String(ms.project_id).slice(0, 18) : ''}`
      : 'memory disabled: set [memory] enabled = true in config.toml';
  } catch { /* renderer survives a missing memory surface */ }
  } catch (e) { $('tag-model').textContent = 'Connection unavailable'; $('tag-model').title = String(e.message || e); const mm2 = $('menubar-model'); if (mm2) mm2.textContent = 'Connection unavailable'; }
  try {
    const cfg2 = await window.muse.getConfig();
    $('wb-model').textContent = cfg2.llm.model || 'no model';
    $('wb-sentinel').textContent = String(cfg2.sentinel.mode).toUpperCase();
  } catch { /* workbench optional */ }
  updateStatusStrip();
}

/* ---------- permission mode ---------- */

const MODES = ['ask', 'accept_edits', 'plan', 'auto'];
const MODE_LABELS = {
  ask: 'Asks before acting',
  accept_edits: 'Edits files on its own',
  plan: 'Plans only, changes nothing',
  auto: 'Runs on its own',
};
const MODE_TIPS = {
  ask: 'Muse asks before it changes a file, runs a command or opens a web page. Click to change.',
  accept_edits: 'Muse edits files in your folder without asking. Commands and web pages still ask. Click to change.',
  plan: 'Muse only reads and plans. It cannot change files or run commands. Click to change.',
  auto: 'Muse works without asking. Risky commands, such as deleting files, still ask. Click to change.',
};

$('mode-toggle').addEventListener('click', guarded(async () => {
  const cfg = await window.muse.getConfig();
  const cur = MODES.includes(cfg.sentinel.mode) ? cfg.sentinel.mode : 'ask';
  const next = MODES[(MODES.indexOf(cur) + 1) % MODES.length];
  const res = await window.muse.setMode(next);
  if (res && res.ok) refreshStatus();
}));

/* ---------- settings modal ---------- */

const backdrop = $('backdrop');
// Place the modal layer after the sidebar: its headings come before the page
// content in reading order, and the drawer that opens it stays first.
const sidebar = typeof document.querySelector === 'function' ? document.querySelector('.history') : null;
if (sidebar && sidebar.nextSibling) sidebar.parentNode.insertBefore(backdrop, sidebar.nextSibling);
const settingsUI = window.MuseSettings?.create({ visibleModels: () => modelUI?.draftModels() || [] });
const boxUI = window.MuseBox.create({busy:()=>busy||loadingSession||!!currentApproval});
const sandboxUI = window.MuseSandbox?.create({api:window.muse,busy:()=>busy||loadingSession||!!currentApproval});
const learningUI = window.MuseLearning?.create({api:window.muse,busy:()=>busy||loadingSession||!!currentApproval});
designUI = window.MuseDesign?.create({api:window.muse,busy:()=>busy||loadingSession||!!currentApproval,submitBrief:text=>{if(!text?.trim()||busy||loadingSession||currentApproval||switchingModel)return false;void submit(text);return true;}});
// Give the panel launchers the same line icon as the rest of the rail.
try {
  const decorate=(id, paths)=>{
    const button=$(id);if(!button)return;
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
    for(const d of paths){const path=document.createElementNS('http://www.w3.org/2000/svg','path');path.setAttribute('d',d);svg.append(path);}
    button.prepend(svg);
  };
  decorate('learning-open',['M4 19V9','M9 19V5','M14 19v-7','M19 19V7']);
  decorate('design-open',['M4 5h16v14H4z','M4 10h16','M10 10v9']);
} catch { /* the rail stays usable without the decorative icons */ }
let lastLearningActivity=0;
for(const eventName of ['pointerdown','keydown'])window.addEventListener(eventName,()=>{
  if(Date.now()-lastLearningActivity>750){lastLearningActivity=Date.now();window.muse.learningActivity?.();}
},{capture:true,passive:true});
if (window.muse?.boxStatus) boxUI.refresh();
const modelUI = window.MuseModelPicker.create({
  changed: () => settingsUI?.changed(),
  busy: () => busy || loadingSession || !!currentApproval,
  switching: active => { switchingModel = active; if (active) modelRevision++; sendBtn.disabled = active || busy || loadingSession; },
  vision: async (models) => {
    try { return await window.muse.attachModelCaps(models); }
    catch { return {}; }
  },
  select: async model => {
    const result = await window.muse.selectModel(model);
    if (result?.ok) { $('tag-model').textContent = result.model; const mm3 = $('menubar-model'); if (mm3) mm3.textContent = result.model; $('wb-model').textContent = result.model; if (statusCache?.llm) statusCache.llm.model = result.model; }
    return result;
  },
  manage: async () => { await openSettings(); modelUI.showSettings(); },
});
$('f-base').addEventListener('input', () => { modelUI.changedEndpoint($('f-base').value); settingsUI?.changed(); });
let modelFetchVersion = 0;

// Free online services. Muse ships no keys: a chip fills the endpoint and
// links to the page where the user gets their own key.
let freeProviderList = [];
function freeProviderFor(base) {
  const b = String(base || '').trim().replace(/\/+$/, '').toLowerCase();
  return freeProviderList.find(p => p.base_url.toLowerCase() === b) || null;
}
function renderFreeHint() {
  const hint = $('free-hint'); if (!hint) return;
  const p = freeProviderFor($('f-base').value);
  for (const chip of document.querySelectorAll('.free-chip')) chip.setAttribute('aria-pressed', String(!!p && chip.dataset.id === p.id));
  hint.replaceChildren();
  if (!p) return;
  const link = document.createElement('a'); link.href = p.key_url; link.target = '_blank'; link.rel = 'noopener';
  link.textContent = `Get your free ${p.label} key`;
  hint.append(`${p.note} `, link, ', then paste it below. Muse picks a model once the key is in.');
}
function chooseFreeProvider(p) {
  if (!p || !settingsOpen) return;
  $('f-base').value = p.base_url;
  $('model-list').value = '';
  $('f-key').value = '';   // a key for another service never travels to this one
  $('chat-key-hint').textContent = `Paste your ${p.label} key. It is stored securely on this device; a key saved for another service is never sent here.`;
  $('f-base').dispatchEvent(new Event('input', { bubbles: true }));
  $('model-list').dispatchEvent(new Event('input', { bubbles: true }));
  renderFreeHint();
  $('f-key').focus();
}
// Claude: its options card shows while the endpoint is Anthropic's.
const CLAUDE_BASE = 'https://api.anthropic.com/v1';
function isClaudeBase(base) {
  try { return /(^|\.)anthropic\.com$/i.test(new URL(String(base || '').trim()).hostname); } catch { return false; }
}
function renderClaudeOptions() {
  const card = $('claude-options');
  if (card) card.hidden = !isClaudeBase($('f-base').value);
}
function fillClaudeOptions(s) {
  $('f-claude-effort').value = ['low', 'medium', 'high', 'xhigh', 'max'].includes(s.effort) ? s.effort : 'high';
  $('f-claude-web').checked = s.claude_web !== false;
  $('f-claude-compaction').checked = s.claude_compaction !== false;
  $('f-claude-fallbacks').checked = s.claude_fallbacks !== false;
  $('f-claude-batch').checked = s.claude_batch === true;
  $('f-claude-budget').value = String(Number(s.goal_task_budget) || 0);
  renderClaudeOptions();
}
function claudePatch() {
  if (!isClaudeBase($('f-base').value)) return {};
  const budget = Math.max(0, Math.floor(Number($('f-claude-budget').value) || 0));
  return {
    effort: $('f-claude-effort').value || 'high',
    claude_web: !!$('f-claude-web').checked,
    claude_compaction: !!$('f-claude-compaction').checked,
    claude_fallbacks: !!$('f-claude-fallbacks').checked,
    claude_batch: !!$('f-claude-batch').checked,
    goal_task_budget: budget,
  };
}
function useClaude() {
  if (!settingsOpen) return;
  $('f-base').value = CLAUDE_BASE;
  $('model-list').value = 'claude-opus-5-5';
  $('f-key').value = '';   // a key for another service never travels to this one
  $('chat-key-hint').textContent = 'Paste a Claude API key, or leave this empty if you ran "ant auth login" in a terminal. A key is stored securely on this device.';
  $('f-base').dispatchEvent(new Event('input', { bubbles: true }));
  $('model-list').dispatchEvent(new Event('input', { bubbles: true }));
  $('f-key').focus();
}
$('f-base').addEventListener('input', renderClaudeOptions);
$('btn-use-claude').addEventListener('click', useClaude);
for (const id of ['f-claude-effort', 'f-claude-web', 'f-claude-compaction', 'f-claude-fallbacks', 'f-claude-batch', 'f-claude-budget']) {
  $(id).addEventListener('change', () => settingsUI?.changed());
  $(id).addEventListener('input', () => settingsUI?.changed());
}
async function loadFreeProviders() {
  const box = $('free-providers');
  if (!box || !window.muse?.freeProviders) return;
  try { freeProviderList = await window.muse.freeProviders(); } catch { freeProviderList = []; }
  const chips = $('free-chips');
  chips.replaceChildren(...freeProviderList.map(p => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'free-chip';
    b.dataset.id = p.id; b.textContent = p.label; b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', () => chooseFreeProvider(p));
    return b;
  }));
  box.hidden = !freeProviderList.length;
  renderFreeHint();
}
$('f-base').addEventListener('input', renderFreeHint);
// A pasted key for a free service is enough to list its models right away.
$('f-key').addEventListener('paste', () => setTimeout(() => {
  if (freeProviderFor($('f-base').value) && $('f-key').value.trim() && !$('btn-fetch').disabled) $('btn-fetch').click();
}, 0));

async function openSettings(tab) {
  if (settingsOpen) { if (tab) showSettingsTab(tab); return; }
  if (switchingModel) return;
  if (memOpen) closeMemory();
  closeMobileHistory();
  if (tab) showSettingsTab(tab);
  dialogReturnFocus = document.activeElement;
  settingsOpen = true;
  document.body.classList.add('settings-open');
  backdrop.classList.add('active');
  $('settings-err').textContent = '';
  modelFetchVersion++;
  settingsUI?.loading();
  modelUI.setLocked(true);
  try {
  const s = await window.muse.getSettings();
  $('f-base').value = s.base_url || '';
  $('f-key').value = s.api_key || '';
  $('model-list').value = s.model || '';
  fillClaudeOptions(s);
  $('btn-eye').textContent = 'show';
  $('f-key').type = 'password';
  $('chat-key-hint').textContent = s.has_key
    ? 'A key is saved securely or supplied by your environment. Leave empty to keep it.'
    : 'Stored securely on this device. Enter a key, or use your environment key.';
  // embeddings section
  $('f-embed-base').value = s.embed_base_url || '';
  $('f-embed-model').value = s.embed_model || '';
  $('f-embed-key').value = '';
  $('f-embed-key').type = 'password';
  $('btn-embed-eye').textContent = 'show';
  $('embed-key-hint').textContent = s.embed_key_set
    ? 'A key is saved in the OS credential store. Type to replace it; leave empty to keep it.'
    : 'Stored in the OS credential store, never in plain config. Empty = use the chat API key.';
  $('f-base').focus();
  await loadFreeProviders();
  // research keys: show presence only, never the value
  await refreshResearchSettings();
  modelUI.load(s); modelUI.setLocked(false); settingsUI?.loaded(s);
  void renderMemoryModels();
  } catch (e) { settingsUI?.failedLoad(); $('settings-err').textContent = `Cannot load connection: ${e.message || e}`; }
}

function closeSettings() {
  if (settingsUI?.isSaving()) return;
  settingsOpen = false;
  document.body.classList.remove('settings-open');
  modelUI.close();
  backdrop.classList.remove('active');
  if (dialogReturnFocus) dialogReturnFocus.focus();
}

$('btn-settings').addEventListener('click', () => openSettings());
$('settings-close').addEventListener('click', closeSettings);
backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeSettings(); });
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && settingsOpen) closeSettings();
  if ((e.ctrlKey || e.metaKey) && e.key === ',') { e.preventDefault(); openSettings(); }
});

$('btn-eye').addEventListener('click', () => {
  const f = $('f-key');
  const show = f.type === 'password';
  f.type = show ? 'text' : 'password';
  $('btn-eye').textContent = show ? 'hide' : 'show';
});

$('btn-embed-eye').addEventListener('click', () => {
  const f = $('f-embed-key');
  const show = f.type === 'password';
  f.type = show ? 'text' : 'password';
  $('btn-embed-eye').textContent = show ? 'hide' : 'show';
});

$('btn-fetch').addEventListener('click', async () => {
  const btn = $('btn-fetch');
  if (btn.disabled) return;
  const version = ++modelFetchVersion;
  const baseUrl = $('f-base').value.trim(), key = $('f-key').value.trim();
  const err = $('settings-err');
  err.textContent = '';
  $('models-status').textContent = 'Checking the endpoint for available models…';
  btn.disabled = true;
  btn.textContent = 'Fetching…';
  btn.classList.add('busy');
  settingsUI?.fetching(true);
  try {
  const res = await window.muse.fetchModels({
    base_url: baseUrl,
    api_key: key || undefined, // undefined -> use stored key
  });
  if (version !== modelFetchVersion || baseUrl !== $('f-base').value.trim() || key !== $('f-key').value.trim()) {
    if (version === modelFetchVersion) $('models-status').textContent = 'Connection changed. Fetch again to see its models.';
    return;
  }
  btn.disabled = false;
  btn.textContent = 'Fetch models';
  btn.classList.remove('busy');
  if (!res.ok) {
    $('models-status').textContent = '';
    err.textContent = `fetch failed: ${res.error}`;
    return;
  }
  modelUI.available(res.models);
  if (res.preferred) {
    const current = $('model-list').value.trim();
    if (!current || !res.models.includes(current)) {
      $('model-list').value = res.preferred;
      $('model-list').dispatchEvent(new Event('input', { bubbles: true }));
    }
    modelUI.suggest?.([res.preferred, ...res.models.slice(0, 5)]);
    $('models-status').textContent = res.models.length
      ? `${res.models.length} ${res.provider} models you can use. Muse picked ${res.preferred}; press Save connection to start.`
      : `${res.provider} returned no free chat models for this key.`;
    return;
  }
  $('models-status').textContent = res.models.length
    ? `${res.models.length} models found. Browse the library to choose your chat models.`
    : 'The endpoint returned no models. You can enter a model ID manually.';
  } catch (e) { if (version === modelFetchVersion) { $('models-status').textContent = ''; err.textContent = `Fetch failed: ${e.message || e}`; } }
  finally { if (version === modelFetchVersion) { btn.disabled = false; btn.textContent = 'Fetch models'; btn.classList.remove('busy'); settingsUI?.fetching(false); } }
});

/* Keep progress and confirmation visible; local saves never test the provider. */
function saveButtonState(state) {
  modelUI.setLocked(state === 'saving');
  if (settingsUI) { settingsUI.setState(state); return; }
  const btn = $('btn-save');
  btn.disabled = state === 'saving';
  btn.classList.toggle('ok', state === 'saved');
  btn.classList.toggle('failed', state === 'failed');
  btn.textContent = state === 'saving' ? 'Saving…'
    : state === 'saved' ? 'Saved'
    : state === 'failed' ? 'Save failed'
    : t('settings.saveConnection', 'Save connection');
}
$('btn-save').addEventListener('click', async () => {
  if (settingsUI && (settingsUI.isSaving() || !settingsUI.isDirty())) return;
  const err = $('settings-err');
  err.textContent = '';
  try {
  settingsUI?.validate();
  saveButtonState('saving');
  const res = await window.muse.saveSettings({
    base_url: $('f-base').value.trim(),
    api_key: $('f-key').value.trim(),
    model: $('model-list').value.trim(),
    visible_models: modelUI.draftModels(),
    // embeddings: '' keeps chat-endpoint fallback; key '' = keep saved key
    embed_base_url: $('f-embed-base').value.trim(),
    embed_model: $('f-embed-model').value.trim(),
    ...($('f-embed-key').value.trim() ? { embed_api_key: $('f-embed-key').value.trim() } : {}),
    ...claudePatch(),
  });
  if (!res.ok) {
    err.textContent = res.error;
    saveButtonState('failed');
    return;
  }
  modelUI.saved(); saveButtonState('saved');
  refreshStatus();
  } catch (e) {
    err.textContent = `Save failed: ${e.message || e}`;
    saveButtonState('failed');
  }
});

/* ---------- memory drawer ---------- */

let memOpen = false;

async function openMemory() {
  if (!memOpen) dialogReturnFocus = document.activeElement;
  if (settingsOpen) closeSettings();
  memOpen = true;
  if (typeof setNav === 'function') { setNav('memory'); }
  $('mem-close').focus();
  $('mem-backdrop').classList.add('active');
  const sub = $('mem-status');
  sub.textContent = 'loading…';
  $('mem-rows').innerHTML = '';
  try {
    const st = await window.muse.memoryStatus();
    const recordCount = Object.keys(st.health && st.health.memories || {}).length || 0;
    sub.textContent = !st.enabled
      ? 'Memory is off. Set enabled = true under [memory] in config.toml to turn it on.'
      : !st.ready ? `Memory could not start: ${st.error || 'unknown error'}`
      : `${String(st.project_id) === 'personal' ? 'Personal memory' : `Project ${String(st.project_id).slice(0, 32)}`} · ${recordCount} ${recordCount === 1 ? 'record' : 'records'}`;
    if (st.error) {
      const d=document.createElement('div');d.className='mem-empty';d.textContent=st.error;$('mem-rows').append(d);
    }
    if (st.scopes && st.scopes.length) {
      const scopes=document.createElement('div');scopes.className='mem-empty';scopes.textContent='Other memory scopes on this computer: '+st.scopes.map(x=>x.project_id+' ('+x.records+')').join(', ');memAdvanced().append(scopes);
    }
    if (st.enabled) {
      const choose=document.createElement('button');choose.className='mr-btn';choose.textContent='Change memory scope';choose.title='Scopes are kept apart and never merged.';
      choose.addEventListener('click',()=>{
        choose.disabled=true;
        const form=document.createElement('div');form.className='field';
        const help=document.createElement('p');help.className='hint';help.textContent='Choose personal or project memory. Reuse an existing scope ID to recall its records. Scopes are never merged.';
        const modes=document.createElement('div');modes.className='row';
        const personal=document.createElement('button');personal.textContent='Personal';
        const project=document.createElement('button');project.textContent='Project';
        let strategy='manual';
        const scopeLabel=document.createElement('label');scopeLabel.textContent='Scope ID';scopeLabel.setAttribute('for','memory-scope-id');
        const scopeInput=document.createElement('input');scopeInput.id='memory-scope-id';scopeInput.value=st.project_id || '';scopeInput.placeholder='e.g. muse-agent';
        const selectMode=(next)=>{strategy=next;personal.setAttribute('aria-pressed',String(next==='_default'));project.setAttribute('aria-pressed',String(next==='manual'));if(!scopeInput.value)scopeInput.value=next==='_default'?'personal':'';};
        personal.addEventListener('click',()=>selectMode('_default'));
        project.addEventListener('click',()=>selectMode('manual'));
        selectMode(strategy);modes.append(personal,project);
        const actions=document.createElement('div');actions.className='row';
        const apply=document.createElement('button');apply.textContent='Attach memory scope';
        const cancel=document.createElement('button');cancel.textContent='Cancel';
        cancel.addEventListener('click',()=>{form.remove();choose.disabled=false;choose.focus();});
        apply.addEventListener('click',async()=>{
          const project_id=scopeInput.value.trim();
          if(!project_id){sub.textContent='Enter a scope ID before attaching memory.';scopeInput.focus();return;}
          apply.disabled=true;apply.textContent='Attaching…';
          try{
            const result=await window.muse.memoryScope({strategy,project_id});
            if(!result || !result.ok)throw new Error(result && (result.error || result.reason) || 'Memory scope could not be attached.');
            await openMemory();refreshStatus();refreshWorkbenchMemory();
          }catch(e){sub.textContent=String(e.message || e);}
          finally{apply.disabled=false;apply.textContent='Attach memory scope';}
        });
        actions.append(apply,cancel);form.append(help,modes,scopeLabel,scopeInput,actions);memAdvanced().append(form);scopeInput.focus();
      });memAdvanced().append(choose);
    }
    if (!st.enabled || !st.ready) return;
    renderHealth(st);
    renderFlagToggles(st);
    const res = await window.muse.memoryList();
    if (!res.ok) {
      $('mem-rows').innerHTML = '';
      const d = document.createElement('div');
      d.className = 'mem-empty';
      d.textContent = `could not read memory: ${res.error}`;
      $('mem-rows').append(d);
      return;
    }
    const rows = (res.memories || []).filter(m => m.status !== 'deleted' && m.status !== 'superseded');
    await renderRecallExplain();
    if (!rows.length) {
      const d = document.createElement('div');
      d.className = 'mem-empty';
      d.textContent = 'Nothing stored yet. What you work on in chats is saved here as memories you can search, edit or delete.';
      $('mem-rows').append(d);
      return;
    }
    const tools = document.createElement('div'); tools.className = 'mem-tools';
    const search = document.createElement('input'); search.type = 'search'; search.className = 'mem-search';
    search.placeholder = 'Search memories…'; search.setAttribute('aria-label', 'Search memories');
    const count = document.createElement('span'); count.className = 'mem-count'; count.setAttribute('role', 'status');
    tools.append(search, count);
    const list = document.createElement('div'); list.className = 'mem-list';
    $('mem-rows').append(tools, list);
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const shown = q ? rows.filter(m => String(m.text || '').toLowerCase().includes(q)) : rows;
      count.textContent = q ? `${shown.length} of ${rows.length}` : `${rows.length} memories`;
      list.replaceChildren(...shown.map(m => memRow(m, sub)));
      if (!shown.length) { const d = document.createElement('div'); d.className = 'mem-empty'; d.textContent = 'No memory contains that text.'; list.append(d); }
    };
    search.addEventListener('input', draw);
    draw();
  } catch (e) {
    const d = document.createElement('div');
    d.className = 'mem-empty';
    d.textContent = `The memory panel hit an error: ${String(e && e.message || e)}`;
    $('mem-rows').append(d);
  }
}

// One stored memory: its text, what kind it is, and edit or delete.
function memRow(m, sub) {
  const row = document.createElement('div');
  row.className = 'mem-row';
  const txt = document.createElement('div');
  txt.className = 'mr-text';
  txt.textContent = m.text || '';
  const meta = document.createElement('div');
  meta.className = 'mr-meta';
  const pill = document.createElement('span');
  pill.className = `mr-pill ${m.status}`;
  pill.textContent = m.status === 'pending_embed' ? 'indexing' : m.status;
  meta.append(pill);
  for (const k of [m.type, m.provenance === 'user' ? 'you said' : m.provenance]) {
    if (!k) continue;
    const s = document.createElement('span'); s.textContent = k; meta.append(s);
  }
  if (m.last_used) { const s = document.createElement('span'); s.textContent = `used ${relativeStamp(m.last_used)}`; meta.append(s); }
  if (m.injection_risk > 0) {
    const r = document.createElement('span');
    r.textContent = 'looks like instructions';
    r.style.color = 'var(--amber)';
    meta.append(r);
  }
  const acts = document.createElement('span');
  acts.className = 'mr-actions';
  // quarantined rows: the ONLY way out is explicit user review (spec §7)
  if (m.status === 'quarantined') {
    const safe = document.createElement('button');
    safe.className = 'mr-btn safe';
    safe.textContent = 'Mark safe';
    safe.addEventListener('click', async () => {
      const r = await window.muse.memoryQuarantineReview({ id: m.id, verdict: 'safe' });
      if (!r.ok) { sub.textContent = r.error || r.reason; return; }
      openMemory();
    });
    acts.append(safe);
  }
  const edit = document.createElement('button');
  edit.className = 'mr-btn';
  edit.textContent = 'Edit';
  edit.setAttribute('aria-label', 'Edit this memory');
  edit.addEventListener('click', () => {
    const area = document.createElement('textarea'); area.className = 'mr-edit'; area.value = m.text || ''; area.rows = Math.min(8, Math.max(2, Math.ceil((m.text || '').length / 80)));
    area.setAttribute('aria-label', 'Memory text');
    const save = document.createElement('button'); save.className = 'mr-btn primary'; save.textContent = 'Save';
    const cancel = document.createElement('button'); cancel.className = 'mr-btn'; cancel.textContent = 'Cancel';
    const bar = document.createElement('div'); bar.className = 'mr-edit-bar'; bar.append(save, cancel);
    txt.replaceWith(area); meta.hidden = true; row.append(bar); area.focus();
    cancel.addEventListener('click', () => { area.replaceWith(txt); bar.remove(); meta.hidden = false; edit.focus(); });
    save.addEventListener('click', async () => {
      save.disabled = true; save.textContent = 'saving…';
      const r = await window.muse.memoryEdit(m.id, area.value);
      if (!r || !r.ok) { sub.textContent = `could not save: ${r && (r.error || r.reason) || 'unknown error'}`; save.disabled = false; save.textContent = 'Save'; return; }
      sub.textContent = r.status === 'quarantined' ? 'saved, but the new text looks like instructions, so it waits for your review' : 'saved: Muse uses the corrected text from the next answer';
      openMemory();
    });
  });
  const del = document.createElement('button');
  del.className = 'mr-btn danger';
  del.textContent = 'Delete';
  del.addEventListener('click', async () => {
    const r = await window.muse.memoryDelete(m.id);
    if (!r.ok) { sub.textContent = r.error || r.reason; return; }
    openMemory();
  });
  acts.append(edit, del);
  meta.append(acts);
  row.append(txt, meta);
  return row;
}

// "Used for your last answer": which memories went in and why.
async function renderRecallExplain() {
  if (!window.muse.memoryExplain) return;
  let x;
  try { x = await window.muse.memoryExplain(); } catch { return; }
  if (!x || !x.ok || !x.records || !x.records.length) return;
  const box = document.createElement('section'); box.className = 'mem-why';
  box.setAttribute('aria-labelledby', 'mem-why-title');
  const h = document.createElement('h3'); h.id = 'mem-why-title'; h.textContent = 'Used for your last answer';
  const q = document.createElement('p'); q.className = 'mem-why-q';
  const short = x.question.length > 140 ? x.question.slice(0, 140) + '…' : x.question;
  q.textContent = `${short ? `“${short}” · ` : ''}${x.records.length} memor${x.records.length === 1 ? 'y' : 'ies'} · ${x.tokens_used} of ${x.tokens_budget} memory tokens`;
  const ul = document.createElement('ul');
  for (const r of x.records) {
    const li = document.createElement('li');
    const t = document.createElement('span'); t.className = 'mem-why-text'; t.textContent = r.text == null ? '(since deleted)' : r.text;
    const why = document.createElement('span'); why.className = 'mem-why-reason';
    const pct = (v) => `${Math.round(v * 100)}%`;
    why.textContent = r.reason === 'preference' ? 'a preference you stated, always included'
      : r.reason === 'asked' ? 'you asked what Muse remembers'
      : [r.match != null ? `matches your question ${pct(r.match)}` : '', r.usefulness != null ? `helpfulness from past grades ${pct(r.usefulness)}` : ''].filter(Boolean).join(' · ');
    li.append(t, why); ul.append(li);
  }
  box.append(h, q, ul);
  $('mem-rows').append(box);
}

/* ---------- health metrics + policy toggles (memory drawer) ---------- */

function fmtPct(x) { return x == null ? 'not measured' : Math.round(x * 100) + '%'; }

function renderHealth(st) {
  const sub = $('mem-status');
  const h = st.health || {};
  const box = document.createElement('div');
  box.className = 'mem-health';
  const grid = document.createElement('dl');
  grid.className = 'mh-grid';
  const line = (label, val, title) => {
    const k = document.createElement('dt'); k.className = 'mh-k'; k.textContent = label;
    const v = document.createElement('dd'); v.className = 'mh-v'; v.textContent = val;
    if (title) k.title = title;
    grid.append(k, v);
  };
  line('Memory used in answers', h.utilization == null ? 'Not measured yet' : `${fmtPct(h.utilization)} of ${h.utilization_turns || 0} turns`, 'How often packed memories were actually cited.');
  line('Answers with memory', h.c_empty_share == null ? 'Not measured yet' : `${h.requests_packed || 0} of ${h.requests_total || 0}`, 'Requests that carried at least one memory.');
  const cap = h.daily_token_cap == null ? 'no limit' : `limit ${h.daily_token_cap}`;
  const today = h.usage_today ? h.usage_today.embed_tokens + h.usage_today.llm_tokens : 0;
  line('Memory tokens today', `${today} (${cap})`, h.usage_today ? `Embedding ${h.usage_today.embed_tokens}, model ${h.usage_today.llm_tokens}` : '');
  const cal = h.calibration ? Object.entries(h.calibration).filter(([, b]) => b.n).map(([k, b]) => `${k}: ${b.good} of ${b.n} good`).join(' · ') : '';
  line('Answer grades', cal || 'None yet. Rate an answer to start.');
  if (h.deletions) line('Deleted items', String(h.deletions));
  if (h.budget && h.budget.level) line('Memory budget', `level ${h.budget.level} · ${h.budget.allowance} tokens`);
  box.append(grid);
  const actions = document.createElement('div');
  actions.className = 'mh-actions';
  const exportBtn = document.createElement('button');
  exportBtn.className = 'mr-btn';
  exportBtn.textContent = 'Export (JSONL)';
  exportBtn.addEventListener('click', async () => {
    const r = await window.muse.memoryExport();
    if (r.ok) addSysNote(`memory: exported ${r.rows} rows to ${r.file} (excluded ${r.deleted_excluded} deleted)`, false, 'mem');
    else sub.textContent = r.error || 'export failed';
  });
  const extractBtn = document.createElement('button');
  extractBtn.className = 'mr-btn';
  extractBtn.textContent = 'Extract now';
  extractBtn.title = 'Turn this session into memories now instead of at the end.';
  extractBtn.addEventListener('click', async () => {
    const r = await window.muse.memoryExtractNow();
    if (r && r.ok) { addSysNote(`memory: extraction done (${r.extracted || 0} new)`, false, 'mem'); openMemory(); }
    else if (r) sub.textContent = r.error || r.reason || 'extraction skipped';
  });
  const deletedBtn = document.createElement('button');
  deletedBtn.className = 'mr-btn';
  deletedBtn.textContent = 'Deleted items';
  deletedBtn.addEventListener('click', async () => {
    const r = await window.muse.memoryDeleted();
    if (!r.ok) { sub.textContent = r.error; return; }
    const d = document.createElement('div');
    d.className = 'mem-empty';
    d.textContent = r.deletions.length
      ? 'Deleted: ' + r.deletions.map(x => `${x.id.slice(0, 20)}… (${x.deleted_at.slice(0, 10)}, ${x.reason || 'no reason'}; limits: pre-existing exports, backups, host transcripts, provider retention)`).join('; ')
      : 'No deletions in this scope.';
    box.append(d);
  });
  actions.append(exportBtn, extractBtn, deletedBtn);
  box.append(actions);
  memAdvanced('health').append(box);
}

// Health numbers, switches and maintenance live in one closed section at the
// end of the drawer: the memories themselves come first. CSS order keeps it
// last whatever order the parts are added in, and fixed slots keep the parts
// in the same order inside it.
function memAdvanced(slot) {
  const rows = $('mem-rows');
  let adv = [...(rows.children || [])].find(c => c.className === 'mem-advanced');
  if (!adv) {
    adv = document.createElement('details');
    adv.className = 'mem-advanced';
    const sum = document.createElement('summary');
    sum.textContent = 'Health and tools';
    adv.slots = {};
    adv.append(sum);
    for (const name of ['health', 'flags', 'tools']) {
      const box = document.createElement('div');
      box.className = `mem-slot mem-slot-${name}`;
      adv.slots[name] = box;
      adv.append(box);
    }
    rows.append(adv);
  }
  return adv.slots[slot || 'tools'];
}

function renderFlagToggles(st) {
  const flags = st.flags || {};
  const names = { adaptive_ranking: 'adaptive ranking', adaptive_budget: 'adaptive budget', query_clustering: 'query clustering' };
  const row = document.createElement('div');
  row.className = 'mem-flags';
  const label = document.createElement('span');
  label.className = 'mh-k';
  label.textContent = 'Learning';
  row.append(label);
  // Set in config.toml: shown as status, not as switches.
  for (const [k, disp] of Object.entries(names)) {
    const s = document.createElement('span');
    s.className = 'mh-chip' + (flags[k] ? ' on' : '');
    s.textContent = `${disp[0].toUpperCase()}${disp.slice(1)}: ${flags[k] ? 'on' : 'off'}`;
    row.append(s);
  }
  memAdvanced('flags').append(row);
}

function closeMemory() {
  memOpen = false;
  if (typeof setNav === 'function') { setNav('chat'); }
  $('mem-backdrop').classList.remove('active');
  if (dialogReturnFocus) dialogReturnFocus.focus();
}

$('btn-memory').addEventListener('click', openMemory);
$('btn-learn-style').addEventListener('click', learnMyStyle);
$('mem-close').addEventListener('click', closeMemory);
$('mem-backdrop').addEventListener('click', (e) => { if (e.target === $('mem-backdrop')) closeMemory(); });
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && memOpen) closeMemory();
});

/* ---------- Studio workspace controls ---------- */
const SETTINGS_TABS = ['connection', 'you', 'workspace', 'mcp', 'shortcuts', 'about'];

/* ---------- personal memory (Settings → You) ----------
 * What the user writes about themselves applies in every chat. It saves as
 * they type; facts come from "remember that …" in chat or the Add field. */
const DETAIL_HINT = { brief: 'Brief: the answer, and only what you need to act on it.', balanced: 'Balanced: as long as the question needs.', detailed: 'Detailed: the reasoning, an example and the edge cases, with headings for longer answers.' };
let personalSaveTimer = null;
function setYouState(text) { const el = $('you-state'); if (el) el.textContent = text; }
function renderPersonal(p) {
  if (!p || !$('panel-you')) return;
  if (document.activeElement !== $('you-about')) $('you-about').value = p.about || '';
  if (document.activeElement !== $('you-respond')) $('you-respond').value = p.respond || '';
  for (const b of document.querySelectorAll('.you-detail button')) b.setAttribute('aria-checked', String(b.dataset.detail === p.detail));
  $('you-detail-hint').textContent = DETAIL_HINT[p.detail] || DETAIL_HINT.balanced;
  const list = $('you-facts');
  list.replaceChildren(...(p.facts || []).map(f => {
    const li = document.createElement('li');
    const text = document.createElement('span'); text.className = 'you-fact-text'; text.textContent = f.text;
    const del = document.createElement('button'); del.type = 'button'; del.className = 'you-fact-del'; del.textContent = 'Delete';
    del.setAttribute('aria-label', `Delete: ${f.text}`);
    del.addEventListener('click', guarded(async () => { const r = await window.muse.personalRemove(f.id); if (r?.ok) renderPersonal(r.personal); else setYouState(r?.error || 'Could not delete.'); }));
    li.append(text, del);
    return li;
  }));
  $('you-facts-empty').hidden = !!(p.facts || []).length;
}
function renderLessons(lessons) {
  const list = $('you-lessons');
  if (!list) return;
  list.replaceChildren(...(lessons || []).map(l => {
    const li = document.createElement('li');
    const body = document.createElement('div'); body.className = 'you-lesson';
    const text = document.createElement('span'); text.className = 'you-fact-text';
    text.textContent = l.problem + (l.fix ? ` What worked: ${l.fix}` : '');
    const meta = document.createElement('span'); meta.className = 'you-lesson-meta';
    const folder = String(l.project || '').split(/[\\/]/).filter(Boolean).pop() || 'project';
    meta.textContent = [folder, l.task ? `while: ${l.task}` : '', l.count > 1 ? `seen ${l.count} times` : ''].filter(Boolean).join(' · ');
    meta.title = l.project || '';
    body.append(text, meta);
    const del = document.createElement('button'); del.type = 'button'; del.className = 'you-fact-del'; del.textContent = 'Delete';
    del.setAttribute('aria-label', `Delete lesson: ${l.problem}`);
    del.addEventListener('click', guarded(async () => { const r = await window.muse.lessonsRemove(l.id); if (r?.ok) renderLessons(r.lessons); else setYouState(r?.error || 'Could not delete.'); }));
    li.append(body, del);
    return li;
  }));
  $('you-lessons-empty').hidden = !!(lessons || []).length;
}
async function loadLessons() {
  if (!window.muse?.lessonsList) return;
  const r = await window.muse.lessonsList().catch(() => null);
  if (r?.ok) renderLessons(r.lessons);
}
async function loadPersonal() {
  if (!window.muse?.personalGet) return;
  const r = await window.muse.personalGet().catch(() => null);
  if (r?.ok) renderPersonal(r.personal);
}
async function savePersonal(patch) {
  setYouState('Saving…');
  const r = await window.muse.personalUpdate(patch).catch(e => ({ ok: false, error: e.message }));
  setYouState(r?.ok ? 'Saved' : `Not saved: ${r?.error || 'unknown error'}`);
  if (r?.ok) for (const b of document.querySelectorAll('.you-detail button')) b.setAttribute('aria-checked', String(b.dataset.detail === r.personal.detail));
  if (r?.ok) $('you-detail-hint').textContent = DETAIL_HINT[r.personal.detail] || DETAIL_HINT.balanced;
}
function queuePersonalSave() {
  clearTimeout(personalSaveTimer);
  setYouState('Unsaved changes');
  personalSaveTimer = setTimeout(() => { personalSaveTimer = null; void savePersonal({ about: $('you-about').value, respond: $('you-respond').value }); }, 600);
}
if ($('panel-you')) {
  for (const id of ['you-about', 'you-respond']) {
    $(id).addEventListener('input', queuePersonalSave);
    $(id).addEventListener('blur', () => { if (personalSaveTimer) { clearTimeout(personalSaveTimer); personalSaveTimer = null; void savePersonal({ about: $('you-about').value, respond: $('you-respond').value }); } });
  }
  for (const b of document.querySelectorAll('.you-detail button')) b.addEventListener('click', () => { void savePersonal({ detail: b.dataset.detail }); });
  $('you-add').addEventListener('submit', guarded(async (e) => {
    e.preventDefault();
    const text = $('you-add-text').value.trim(); if (!text) return;
    const r = await window.muse.personalAdd(text);
    if (!r?.ok) { setYouState(r?.error || 'Could not add.'); return; }
    $('you-add-text').value = ''; renderPersonal(r.personal); setYouState(r.duplicate ? 'Already remembered' : r.replaced?.length ? 'Updated: replaced the older value' : 'Added');
  }));
}

// "remember that …" / "forget …" in chat, and /remember, /forget. Saving is
// explicit: only these words add to personal memory, never Muse on its own.
// The command forms stop here; the natural forms also go to Muse, which sees
// the updated memory with that same message.
async function handleMemoryCommand(text) {
  if (!window.muse?.personalAdd) return false;
  const slash = /^\/(remember|forget)(?:\s+([\s\S]+))?$/i.exec(text);
  const said = slash ? null : /^(?:please\s+)?(remember|forget)(?:\s+that|\s*:)\s+([\s\S]+)$/i.exec(text);
  const m = slash || said;
  if (!m) return false;
  const verb = m[1].toLowerCase(), what = (m[2] || '').trim().replace(/[.!]+$/, '');
  if (!what) { await openSettings('you'); return true; }
  if (verb === 'remember') {
    const r = await window.muse.personalAdd(what);
    if (!r?.ok) { addSysNote(`could not remember that: ${r?.error || 'unknown error'}`, true); return !!slash; }
    addSysNote(r.duplicate ? `already in your personal memory: “${r.fact.text}”`
      : r.replaced?.length ? `updated your personal memory: “${r.fact.text}” replaces ${r.replaced.map(f => `“${f.text}”`).join(', ')}.`
      : `saved to your personal memory: “${r.fact.text}”. Settings → You lists everything Muse keeps about you.`, false, 'mem');
  } else {
    const r = await window.muse.personalForget(what);
    if (!r?.ok) { addSysNote(`could not forget that: ${r?.error || 'unknown error'}`, true); return !!slash; }
    addSysNote(r.removed.length ? `removed from your personal memory: ${r.removed.map(f => `“${f.text}”`).join(', ')}` : `nothing in your personal memory matched “${what}”. Settings → You lists what is there.`, false, 'mem');
  }
  if (slash) { input.value = ''; autosize(); }
  return !!slash;
}
function showSettingsTab(name) {
  if (!SETTINGS_TABS.includes(name)) name = 'connection';
  if (name === 'you') { void loadPersonal(); void loadLessons(); }
  const content = document.querySelector?.('.settings-content'); if (content) content.scrollTop = 0;
  settingsUI?.selectTab(name);
  for (const section of SETTINGS_TABS) {
    $('tab-' + section)?.setAttribute('aria-selected', String(name === section));
    const panel = $('panel-' + section);
    if (panel) panel.hidden = name !== section;
  }
  // Saving only exists where credentials are edited; the other tabs have a
  // single honest action (Close).
  const saveBtn = $('btn-save'), saveNote = $('settings-save-note');
  if (saveBtn) saveBtn.hidden = name !== 'connection';
  if (saveNote) saveNote.hidden = name !== 'connection';
  if (name === 'mcp') renderMcpList();
  if (name === 'about') refreshAbout();
}
for (const name of SETTINGS_TABS) {
  $('tab-' + name)?.addEventListener('click', () => showSettingsTab(name));
}

let aboutLoaded = false;
async function refreshAbout() {
  const version = $('about-version'), runtime = $('about-runtime');
  if (!aboutLoaded) {
    aboutLoaded = true;
    try {
      const info = await window.muse.appInfo?.();
      if (info && info.version && version) version.textContent = `Muse Agent ${info.version}`;
      if (info && runtime) {
        const os = info.platform === 'win32' ? 'Windows' : info.platform === 'darwin' ? 'macOS' : 'Linux';
        runtime.textContent = [os, info.electron ? `Electron ${info.electron}` : ''].filter(Boolean).join(' · ');
      }
    } catch {
      if (runtime) runtime.textContent = 'Version unavailable';
    }
  }
}
$('btn-check-update')?.addEventListener('click', async () => {
  const status = $('about-update');
  const btn = $('btn-check-update');
  if (!status || !btn || typeof window.muse.checkUpdate !== 'function') return;
  btn.disabled = true; status.textContent = tr('about.checking', 'Checking…');
  try {
    const r = await window.muse.checkUpdate();
    if (!r || !r.ok) status.textContent = tr('about.checkFailed', 'Could not reach the update server.');
    else if (r.update) status.textContent = tr('about.updateReady', `Version ${r.latest} is available.`);
    else status.textContent = tr('about.upToDate', 'You are up to date.');
  } catch { status.textContent = tr('about.checkFailed', 'Could not reach the update server.'); }
  btn.disabled = false;
});
// Update button: appears in the navbar and in About when a newer release is
// on GitHub. One click downloads it; the next restarts into the new version.
// The portable exe cannot replace itself, so there the button opens the
// release page instead.
function renderAppUpdate(s) {
  if (!s) return;
  const navBtn = $('btn-app-update'), aboutBtn = $('btn-about-update'), status = $('about-update');
  const show = ['available', 'downloading', 'ready'].includes(s.status);
  let label = '', note = '';
  if (s.status === 'available') {
    label = s.mode === 'install' ? `Update to ${s.latest}` : `Get ${s.latest}`;
    note = s.error ? `Download stopped: ${s.error}. Try again.` : `Version ${s.latest} is available.`;
  } else if (s.status === 'downloading') {
    label = `Downloading ${s.percent || 0}%`;
    note = `Downloading version ${s.latest}. You can keep working.`;
  } else if (s.status === 'ready') {
    label = 'Restart to update';
    note = `Version ${s.latest} is ready. Muse restarts to finish; your chats stay.`;
  }
  for (const btn of [navBtn, aboutBtn]) {
    if (!btn) continue;
    btn.hidden = !show;
    btn.textContent = label;
    btn.disabled = s.status === 'downloading';
    btn.setAttribute('aria-busy', String(s.status === 'downloading'));
  }
  if (navBtn) navBtn.title = show ? note : '';
  if (status && show) status.textContent = note;
}
async function onAppUpdateClick() {
  const s = await window.muse.updateState?.();
  if (!s) return;
  if (s.status === 'ready') {
    const r = await window.muse.installUpdate();
    if (r && !r.ok && $('about-update')) $('about-update').textContent = r.error;
    return;
  }
  const r = await window.muse.downloadUpdate();
  if (r && !r.ok && $('about-update')) $('about-update').textContent = `Download failed: ${r.error}`;
}
$('btn-app-update')?.addEventListener('click', onAppUpdateClick);
$('btn-about-update')?.addEventListener('click', onAppUpdateClick);
if (typeof window.muse.onAppUpdate === 'function') {
  window.muse.onAppUpdate(renderAppUpdate);
  window.muse.updateState?.().then(renderAppUpdate).catch(() => {});
}
$('btn-open-data')?.addEventListener('click', async () => {
  const note = $('about-data-path');
  const r = await window.muse.openDataFolder?.();
  if (note && r && r.ok && r.path) note.textContent = `Data folder: ${r.path}`;
  else if (note && r && !r.ok) note.textContent = tr('about.openFailed', 'Could not open the data folder from here.');
});
$('btn-export-about')?.addEventListener('click', () => $('btn-export')?.click());

// Shortcuts the tooltips promise (Alt 1–4). Dialogs own the keyboard.
window.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.defaultPrevented) return;
  const target = { 1: 'nav-chat', 2: 'nav-projects', 3: 'nav-activity', 4: 'nav-memory' }[e.key];
  if (!target || settingsOpen || memOpen) return;
  const btn = $(target);
  if (!btn) return;
  e.preventDefault();
  btn.click();
});
for (const [id, key, cls] of [['pref-compact', 'compact', 'compact'], ['pref-tools', 'tools', 'hide-tools'], ['pref-enter', 'enter', null]]) {
  $(id).addEventListener('change', () => {
    prefs[key] = $(id).checked;
    if (cls) document.body.classList.toggle(cls, key === 'tools' ? !prefs[key] : prefs[key]);
    $('send-hint').textContent = prefs.enter ? t('meta.sendHintEnter', 'Enter to send · Shift Enter for a new line') : t('meta.sendHintCtrl', 'Ctrl / ⌘ Enter to send');
  });
}
function toggleFocus() { const on = document.body.classList.toggle('focus-mode'); $('btn-focus').setAttribute('aria-pressed', String(on)); }

/* ---------- workbench (right panel) ---------- */
const wbLogEl = $('wb-log');
let wbCounters = { msgs: 0, tools: 0 };
// Token accounting surfaced from real provider usage (done events carry the
// per-run totals the LLM reported). 'approximate' when some calls went
// unreported — never present an estimate as exact.
let sessionUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, approximate: false };
let sessionToolErrors = 0;
function fmtTok(n) {
  if (!n) return '0';
  return n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n);
}
// One short line per step, in words: "Read config.ts", "Ran npm test".
function stepPhrase(name, args) {
  const a = args || {};
  const base = v => String(v || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  const clip = (v, n = 48) => { const t = String(v || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
  const host = u => { try { return new URL(String(u)).hostname; } catch { return clip(u, 40); } };
  switch (name) {
    case 'read_file': return a.path ? `Read ${base(a.path)}` : 'Read a file';
    case 'write_file': return a.path ? `Wrote ${base(a.path)}` : 'Wrote a file';
    case 'edit_file': return a.path ? `Edited ${base(a.path)}` : 'Edited a file';
    case 'list_dir': return a.path ? `Looked in ${base(a.path) || a.path}` : 'Looked in the folder';
    case 'grep': return a.pattern ? `Searched files for "${clip(a.pattern, 32)}"` : 'Searched the files';
    case 'glob': return a.pattern ? `Found files matching ${clip(a.pattern, 32)}` : 'Found files';
    case 'shell': return a.command ? `Ran ${clip(a.command)}` : 'Ran a command';
    case 'web_fetch': return a.url ? `Opened ${host(a.url)}` : 'Opened a web page';
    case 'web_search': return a.query ? `Searched the web for "${clip(a.query, 36)}"` : 'Searched the web';
    case 'critique': return 'Reviewed the work';
    case 'spawn_agent': return 'Started a helper';
  }
  const words = String(name || 'a tool').replace(/^mcp__[^_]+__/, '').replace(/_/g, ' ').trim();
  return 'Used ' + words;
}
function wbEvent(text, kind) {
  if (!wbLogEl) return;
  wbLogEl.querySelector('.wb-empty')?.remove();
  const item = document.createElement('div');
  item.className = 'wb-ev' + (kind ? ' ' + kind : '');
  const time = document.createElement('time');
  const now = new Date();
  time.dateTime = now.toISOString();
  time.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const dot = document.createElement('i');
  dot.className = 'wb-ev-dot';
  dot.setAttribute('aria-hidden', 'true');
  const body = document.createElement('span');
  body.className = 'wb-ev-text';
  body.textContent = text;
  item.append(time, dot, body);
  wbLogEl.append(item);
  while (wbLogEl.children.length > 80) wbLogEl.firstChild.remove();
  wbLogEl.scrollTop = wbLogEl.scrollHeight;
}
function wbSetStatus(text) { $('wb-status').textContent = text; }

/* ---------- run ledger: one row per run, opening to what it touched ---------- */
const wbRunsEl = $('wb-runs');
const runRows = new Map();     // runId -> {wrap, head, body, run}
const RUN_OUTCOMES = {
  complete:    { label: 'done',        tone: 'ok' },
  max_turns:   { label: 'step limit',  tone: 'warn' },
  cancelled:   { label: 'cancelled',   tone: 'muted' },
  error:       { label: 'failed',      tone: 'err' },
  interrupted: { label: 'interrupted', tone: 'warn' },
};

function runOutcome(outcome) { return RUN_OUTCOMES[outcome] || RUN_OUTCOMES.complete; }
function runClock(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';
}
function runDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '';
  if (ms < 1000) return ms + ' ms';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + ' s';
  return Math.floor(s / 60) + ' m ' + (s % 60) + ' s';
}
function runFiles(run) {
  const f = (run && run.files) || {};
  return { read: Array.isArray(f.read) ? f.read : [], written: Array.isArray(f.written) ? f.written : [], truncated: !!f.truncated };
}
function runFileCount(run) {
  const f = runFiles(run);
  const n = f.read.length + f.written.length;
  return n === 1 ? '1 file' : n + ' files';
}
function runEl(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function refreshRunHead(rec) {
  const o = runOutcome(rec.run.outcome);
  rec.pill.textContent = o.label;
  rec.pill.className = 'wb-run-pill ' + o.tone;
  rec.count.textContent = runFileCount(rec.run);
}

// Detail pane: what the run was, what it read, what it wrote and whether each
// written file still holds the state the run left, then tokens and status.
function fillRunDetail(body, run) {
  body.textContent = '';
  const files = runFiles(run);
  const o = runOutcome(run.outcome);

  const meta = runEl('div', 'wb-run-meta');
  const bits = [];
  if (run.startedAt) bits.push('Started ' + runClock(run.startedAt));
  const dur = runDuration(run.durationMs);
  if (dur) bits.push(dur);
  if (Number.isFinite(run.turns)) bits.push(run.turns + (run.turns === 1 ? ' step' : ' steps'));
  meta.append(runEl('span', 'wb-run-status ' + o.tone, o.label));
  meta.append(runEl('span', 'wb-run-facts', bits.join(' · ') || 'Time not recorded'));
  body.append(meta);

  if (run.error) body.append(runEl('p', 'wb-run-error', run.error));

  const group = (title, emptyText, entries) => {
    const wrap = runEl('div', 'wb-run-group');
    wrap.append(runEl('div', 'wb-run-k', title));
    if (!entries.length) { wrap.append(runEl('p', 'wb-run-none', emptyText)); return wrap; }
    const list = document.createElement('ul');
    list.className = 'wb-run-files';
    for (const entry of entries) {
      const li = document.createElement('li');
      const p = typeof entry === 'string' ? entry : entry.path;
      li.append(runEl('code', 'wb-run-path', p));
      if (entry && entry.state) {
        const stateText = { unchanged: 'unchanged since this run', changed: 'changed since this run', gone: 'no longer on disk', unrecorded: 'hash not recorded' }[entry.state] || entry.state;
        li.append(runEl('span', 'wb-run-state ' + entry.state, stateText));
      }
      list.append(li);
    }
    wrap.append(list);
    return wrap;
  };

  body.append(group(t('run.read', 'Read'), t('run.readNone', 'No files read.'), files.read));
  body.append(group(t('run.written', 'Written'), t('run.writtenNone', 'No files written.'), files.written));
  if (files.written.length && window.muse?.checkpointUndo) body.append(runUndoRow(run));
  if (files.truncated) body.append(runEl('p', 'wb-run-none', t('run.truncated', 'Long run: the list stops at 200 paths.')));

  const u = run.usage || {};
  const tokens = u.total_tokens
    ? fmtTok(u.prompt_tokens || 0) + ' in · ' + fmtTok(u.completion_tokens || 0) + ' out'
    : (run.tokensMissing ? t('run.tokensMissing', 'Model did not report tokens') : t('run.tokensNone', 'No tokens counted'));
  const tokRow = runEl('div', 'wb-run-group');
  tokRow.append(runEl('div', 'wb-run-k', t('run.tokens', 'Tokens')));
  tokRow.append(runEl('p', 'wb-run-value', tokens));
  if (run.toolErrors) tokRow.append(runEl('p', 'wb-run-value', (run.toolErrors === 1 ? '1 tool error' : run.toolErrors + ' tool errors') + ' during this run'));
  if (run.outcome === 'interrupted') tokRow.append(runEl('p', 'wb-run-value', t('run.interrupted', 'The app closed before this run finished; the row comes from its start record.')));
  tokRow.append(runEl('p', 'wb-run-note', t('run.shellNote', 'Shell commands count in git projects: the files they change are listed and can be undone. Outside git, and for files git ignores, shell changes are not tracked.')));
  body.append(tokRow);
}

// Undo for any run in the list, not only the one that just finished. The same
// rule as the chip: a file changed again since the run is left as it is.
function runUndoRow(run) {
  const row = runEl('div', 'wb-run-undo');
  const btn = runEl('button', 'wb-run-undo-btn', t('run.undo', 'Undo this run\'s changes'));
  btn.type = 'button';
  const note = runEl('span', 'wb-run-undo-note', '');
  note.setAttribute('role', 'status');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const res = await window.muse.checkpointUndo(run.runId);
      if (res && res.ok) {
        note.textContent = `${res.restored.length} restored` + (res.skipped.length ? `, ${res.skipped.length} left as is (changed since)` : '');
        btn.remove();
        const rec = runRows.get(run.runId);
        if (rec) void inspectRunRow(rec);
      } else {
        note.textContent = `Undo failed: ${String(res && res.error || 'unknown error')}`;
        btn.disabled = false;
      }
    } catch (e) { btn.disabled = false; reportError(e); }
  });
  row.append(btn, note);
  return row;
}

function addRunRow(run) {
  if (!wbRunsEl || !run || !run.runId) return null;
  const existing = runRows.get(run.runId);
  if (existing) {
    existing.run = run;
    refreshRunHead(existing);
    if (!existing.body.hidden) fillRunDetail(existing.body, existing.run);
    return existing;
  }
  wbRunsEl.querySelector('.wb-runs-empty')?.remove();
  const wrap = runEl('div', 'wb-run');
  const head = runEl('button', 'wb-run-head');
  head.type = 'button';
  head.setAttribute('aria-expanded', 'false');
  const time = runEl('time', 'wb-run-time', runClock(run.startedAt));
  if (run.startedAt) time.dateTime = run.startedAt;
  const pill = runEl('span', 'wb-run-pill');
  const count = runEl('span', 'wb-run-count');
  const req = runEl('span', 'wb-run-req', run.request || 'Untitled run');
  if (run.request) req.title = run.request;
  head.append(time, req, pill, count);
  const body = runEl('div', 'wb-run-body');
  body.hidden = true;
  const rec = { wrap, head, body, pill, count, run };
  runRows.set(run.runId, rec);
  refreshRunHead(rec);

  const close = () => {
    body.hidden = true;
    head.setAttribute('aria-expanded', 'false');
    wrap.classList.remove('open');
  };
  head.addEventListener('click', () => {
    const open = body.hidden;
    body.hidden = !open;
    head.setAttribute('aria-expanded', String(open));
    wrap.classList.toggle('open', open);
    if (open) { fillRunDetail(body, rec.run); void inspectRunRow(rec); }
  });
  head.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !body.hidden) { close(); head.focus(); }
  });
  wrap.append(head, body);
  wbRunsEl.prepend(wrap);
  while (wbRunsEl.children.length > 40) wbRunsEl.lastChild.remove();
  return rec;
}

// Ask main for the run as stored, which hashes each written file now. Offline
// or without a session the row keeps what the done event gave it.
async function inspectRunRow(rec) {
  if (!window.muse?.inspectRun) return;
  try {
    const res = await window.muse.inspectRun(rec.run.runId);
    if (res && res.ok && res.run) {
      // The stored record is the source of truth, but a sparse reply must not
      // wipe facts the done event already carried (tokens, files, request).
      rec.run = {
        ...rec.run,
        ...res.run,
        request: res.run.request || rec.run.request,
        usage: res.run.usage || rec.run.usage,
        files: (res.run.files && (res.run.files.read.length || res.run.files.written.length)) ? res.run.files : rec.run.files,
      };
      refreshRunHead(rec);
      if (!rec.body.hidden) fillRunDetail(rec.body, rec.run);
    }
  } catch { /* keep the live facts */ }
}

async function loadRunLedger() {
  if (!wbRunsEl || !window.muse?.listRuns) return;
  try {
    const res = await window.muse.listRuns();
    if (!res || !res.ok || !Array.isArray(res.runs)) return;
    for (const run of res.runs.slice().reverse()) addRunRow(run);
  } catch { /* ledger stays as it was */ }
}

function clearRunLedger() {
  runRows.clear();
  if (!wbRunsEl) return;
  for (const child of [...wbRunsEl.children]) child.remove();
  const empty = runEl('div', 'wb-runs-empty', t('run.empty', 'No runs yet. Each finished run opens to the files it read and wrote, its tokens and how it ended.'));
  wbRunsEl.append(empty);
}

function wbUpdateDetails() {
  $('wb-msgs').textContent = String(wbCounters.msgs);
  $('wb-tools').textContent = String(wbCounters.tools);
  $('wb-tokens').textContent = sessionUsage.total_tokens
    ? (sessionUsage.approximate ? '≈' : '') + fmtTok(sessionUsage.prompt_tokens) + ' in · ' + fmtTok(sessionUsage.completion_tokens) + ' out'
    : 'not measured';
  $('wb-errors').textContent = String(sessionToolErrors);
  $('wb-session').textContent = activeSessionId ? (crumbTitle || t('wb.savedSession', 'Saved session')) : t('wb.new', 'New');
  updateFeedbackRow();
}

// Answer feedback counters (liked / disliked markers) — read straight from
// the main process so the count survives a restart.
async function updateFeedbackRow() {
  const el = $('wb-feedback');
  if (!el) return;
  try {
    const s = await window.muse.feedbackSummary();
    el.textContent = s && s.total ? `${s.liked} liked · ${s.disliked} disliked` : 'not set';
    if (s && s.total) el.title = 'Grades recorded for the adaptive answer style';
  } catch { el.textContent = 'not set'; }
}
for (const name of ['activity', 'memory', 'details']) {
  $('wb-tab-' + name).addEventListener('click', () => {
    setWorkbenchCollapsed(false);
    for (const sec of ['activity', 'memory', 'details']) {
      $('wb-tab-' + sec).setAttribute('aria-selected', String(name === sec));
      $('wb-panel-' + sec).hidden = name !== sec;
    }
    if (name === 'memory') refreshWorkbenchMemory();
  });
}
function setWorkbenchCollapsed(collapsed, remember = false) {
  $('workbench').classList.toggle('collapsed', collapsed);
  if (remember) { try { window.muse?.setLayout?.({ rightHidden: collapsed }); } catch {} }
  $('workbench').setAttribute('aria-hidden', String(collapsed));
  $('btn-workbench-toggle').setAttribute('aria-expanded', String(!collapsed));
  $('btn-workbench-toggle').title = collapsed ? 'Show right panel' : 'Hide right panel';
  $('wb-close').textContent = '›';
  if (collapsed && remember) $('btn-workbench-toggle').focus();
}
$('wb-close').addEventListener('click', () => setWorkbenchCollapsed(true, true));
$('btn-workbench-toggle').addEventListener('click', () => setWorkbenchCollapsed(!$('workbench').classList.contains('collapsed'), true));
// On a small window the right panel opens over the chat; a click outside closes it.
document.addEventListener?.('pointerdown', event => {
  const wb = $('workbench');
  if (wb.classList.contains('collapsed') || typeof window.matchMedia !== 'function' || !window.matchMedia('(max-width: 1100px)').matches) return;
  if (wb.contains(event.target) || $('btn-workbench-toggle').contains(event.target)) return;
  setWorkbenchCollapsed(true);
});

/* ---------- activity heatmap (wensity github-activity-grid port) -----------
   15-week grid fed by sessions:list updatedAt timestamps. Static-friendly:
   renders once per sessions refresh; level buckets mirror the 5-step scale. */
const heatEl = document.getElementById('wb-heat');
let heatTimer = null;
function renderHeatmap() {
  if (!heatEl || !heatEl.isConnected) return;
  const counts = new Map(); // yyyy-mm-dd → session count
  for (const s of sessionCache) {
    if (!s.updatedAt) continue;
    const d = new Date(s.updatedAt);
    if (isNaN(d)) continue;
    const key = d.toISOString ? d.toISOString().slice(0, 10) : d.toDateString();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const today = new Date();
  const cells = [];
  const start = new Date(today);
  start.setDate(start.getDate() - (7 * 15 - 1 - (6 - start.getDay())));
  const max = Math.max(1, ...counts.values());
  for (let i = 0; i < 15 * 7; i++) {
    const day = new Date(start);
    day.setDate(start.getDate() + i);
    const key = day.toISOString().slice(0, 10);
    const n = counts.get(key) || 0;
    const level = n === 0 ? 0 : Math.min(4, Math.ceil((n / max) * 4));
    cells.push({ level, title: `${key}: ${n} session${n === 1 ? '' : 's'}` });
  }
  heatEl.replaceChildren();
  for (const c of cells) {
    const el = document.createElement('i');
    if (c.level) el.dataset.level = String(c.level);
    el.title = c.title;
    heatEl.append(el);
  }
  const countEl = document.getElementById('wb-heat-count');
  if (countEl) countEl.textContent = sessionCache.length ? `${sessionCache.length} sessions` : 'No sessions yet';
}
function scheduleHeatmap() {
  if (heatTimer) return;
  heatTimer = setTimeout(() => { heatTimer = null; renderHeatmap(); }, 400);
}

/* ---------- gooey nav pill (wensity gooey-navigation-menu port) ----------
   One liquid highlight slides behind the active nav link. Buttons toggle
   aria-pressed, which drives both the pill position and the pressed color. */
const navBtns = ['nav-chat', 'nav-projects', 'nav-activity', 'nav-memory', 'nav-dashboards', 'nav-pages'].map(id => $(id)).filter(Boolean);
const navPill = document.querySelector ? document.querySelector('.nav-pill') : null;
function syncPill() {
  if (!navPill || typeof navPill.getBoundingClientRect !== 'function') return; // test mock
  const active = navBtns.find(b => b.getAttribute('aria-pressed') === 'true');
  if (!active) return;
  const r = active.getBoundingClientRect();
  const wrap = active.parentElement.getBoundingClientRect();
  navPill.style.transform = `translateX(${r.left - wrap.left}px)`;
  navPill.style.width = `${r.width}px`;
}
function setNav(name) {
  for (const b of navBtns) b.setAttribute('aria-pressed', String(((b.dataset && b.dataset.nav) || b.id.slice(4)) === name));
  syncPill();
}
const NAV_ACTIONS = {
  chat: () => {
    if (memOpen) closeMemory();
    const wasView = pagesViewVisible || dashboardsViewVisible || projectsViewVisible;
    pagesViewVisible = false; dashboardsViewVisible = false; projectsViewVisible = false;
    if (wasView) restoreChat();
    input.focus();
  },
  // A page of its own in the centre panel; the sidebar list never moves.
  projects: () => { if (memOpen) closeMemory(); pagesViewVisible = false; dashboardsViewVisible = false; projectsViewVisible = true; renderProjectsView(); },
  activity: () => { if (memOpen) closeMemory(); setWorkbenchCollapsed(false); const tab = $('wb-tab-activity'); if (tab) tab.click(); },
  dashboards: () => { if (memOpen) closeMemory(); projectsViewVisible = false; dashboardsViewVisible = true; renderDashboardsView(); },
  pages: () => { if (memOpen) closeMemory(); projectsViewVisible = false; pagesViewVisible = true; renderPagesView(); },
  memory: () => { openMemory(); },
};
for (const b of navBtns) b.addEventListener('click', () => { const name = (b.dataset && b.dataset.nav) || b.id.slice(4); setNav(name); const act = NAV_ACTIONS[name]; if (act) act(); });
if (window.addEventListener) window.addEventListener('resize', syncPill);
syncPill();

/* ---------- resizable sidebar (Terax panel model, vanilla) ----------
   Drag #sidebar-handle to resize .history. The width is written as --sidebar-w
   on body so the CSS media ladder (which also drives --sidebar-w) is overridden
   by the inline value. Double-click or Enter resets, arrow keys nudge when the
   handle has focus. Every DOM API is feature-guarded so the fake-DOM tests run
   inert instead of crashing (no getBoundingClientRect / setProperty there). */
const SIDEBAR_MIN = 180, SIDEBAR_MAX = 480, SIDEBAR_DEFAULT = 300, GUTTER = 16;
const sidebarHandle = $('sidebar-handle');
function applySidebarW(w) {
  prefs.sidebarW = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(w)));
  const body = document.body;
  if (body && body.style && typeof body.style.setProperty === 'function') {
    body.style.setProperty('--sidebar-w', prefs.sidebarW + 'px');
  }
}
if (sidebarHandle && typeof sidebarHandle.addEventListener === 'function' &&
    typeof sidebarHandle.getBoundingClientRect === 'function') {
  let dragging = false;
  const onMove = (e) => {
    if (!dragging) return;
    const bodyRect = document.body.getBoundingClientRect();
    applySidebarW(e.clientX - bodyRect.left - GUTTER);
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    sidebarHandle.classList.remove('dragging');
    document.body.classList.remove('resizing');
    if (window.removeEventListener) { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); }
  };
  sidebarHandle.addEventListener('pointerdown', (e) => {
    dragging = true;
    sidebarHandle.classList.add('dragging');
    document.body.classList.add('resizing');
    if (window.addEventListener) { window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp); }
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
  });
  sidebarHandle.addEventListener('dblclick', () => applySidebarW(SIDEBAR_DEFAULT));
  sidebarHandle.addEventListener('keydown', (e) => {
    if (!e || !e.key) return;
    const cur = prefs.sidebarW || SIDEBAR_DEFAULT;
    if (e.key === 'Enter') applySidebarW(SIDEBAR_DEFAULT);
    else if (e.key === 'ArrowLeft') applySidebarW(cur - 16);
    else if (e.key === 'ArrowRight') applySidebarW(cur + 16);
  });
}
if (prefs.sidebarW) applySidebarW(prefs.sidebarW);

/* ---------- model context popover (wensity model-context-switcher port) ---------- */
const modelPop = $('model-pop');
function closeModelPop() {
  if (modelPop) modelPop.hidden = true;
  document.removeEventListener('click', onDocClickPop, true);
  window.removeEventListener('resize', closeModelPop);
  window.removeEventListener('keydown', onPopKey);
}
function onDocClickPop(e) { if (modelPop && !modelPop.contains(e.target) && e.target !== $('tag-model')) closeModelPop(); }
function onPopKey(e) { if (e.key === 'Escape') closeModelPop(); }
function openModelPop() {
  if (!modelPop || !modelPop.hidden) return;
  const cfg = statusCache || {};
  const llm = cfg.llm || {};
  const pop = (v) => (v == null || v === '' ? 'not set' : String(v));
  const mpModel = $('mp-model'); if (mpModel) mpModel.textContent = pop(llm.model);
  const mpUrl = $('mp-url'); if (mpUrl) mpUrl.textContent = pop(llm.base_url);
  const mpKey = $('mp-key'); if (mpKey) mpKey.textContent = llm.has_key ? 'configured' : 'missing';
  const mpSent = $('mp-sentinel'); if (mpSent) mpSent.textContent = cfg.sentinel ? pop(cfg.sentinel.mode) : 'not set';
  const mpMem = $('mp-mem'); if (mpMem) mpMem.textContent = statusMem
    ? (statusMem.enabled ? (statusMem.ready ? 'ready' + (statusMem.project_id ? ' · ' + String(statusMem.project_id).slice(0, 10) : '') : 'starting') : 'disabled')
    : 'not set';
  const anchor = $('tag-model');
  if (anchor && typeof anchor.getBoundingClientRect === 'function') {
    const r = anchor.getBoundingClientRect();
    modelPop.style.top = `${Math.round(r.bottom + 10)}px`;
    modelPop.style.right = `${Math.max(8, Math.round(window.innerWidth - r.right))}px`;
  }
  modelPop.hidden = false;
  document.addEventListener('click', onDocClickPop, true);
  window.addEventListener('resize', closeModelPop);
  window.addEventListener('keydown', onPopKey);
}
const tm = $('tag-model');
if (tm) tm.addEventListener('click', () => { modelPop && modelPop.hidden ? openModelPop() : closeModelPop(); });

/* ---------- tooltips: enrich actionable chrome with data-tip ---------- */
const TIPS = [['btn-project', 'Attach a working folder: reads inside it are automatic'], ['btn-leave-project', 'Detach the current project folder'], ['btn-workbench-toggle', 'Show or hide the right panel'], ['btn-focus', 'Distraction-free conversation view'], ['btn-export', 'Save the transcript as Markdown'], ['btn-command', 'Command palette: every action, one query'], ['btn-memory', 'Memory scopes, evidence and health'], ['btn-settings', 'Connection, workspace and shortcuts'], ['mode-toggle', 'Permission mode: ask → accept-edits → plan → auto'], ['btn-new', 'Start a fresh conversation'], ['send', 'Send message'], ['wb-close', 'Collapse the right panel']];
for (const [id, tip] of TIPS) { const el = document.getElementById(id); if (el) el.setAttribute('data-tip', tip); }

$('wb-open-mem').addEventListener('click', openMemory);
async function refreshWorkbenchMemory() {
  try {
    const st = await window.muse.memoryStatus();
    const on = !!(st && st.enabled);
    $('wb-mem').textContent = on ? (st.ready ? 'Ready' : 'Starting') : 'Disabled';
    $('wb-memstat').textContent = on ? (st.ready ? 'Ready' : 'Starting') : 'Disabled';
    $('wb-memcount').textContent = st && st.health && st.health.memories ? String(Object.keys(st.health.memories).length) : 'No records yet';
  } catch { $('wb-mem').textContent = 'not set'; }
}
/* ---------- appearance (persisted beside the config, never web storage) ---------- */
/* ---------- wallpaper ---------- */
// The person's own picture sits behind the three panes. Each pane is filled
// with its theme's pane colour, only as see-through as the text on it allows:
// every text colour keeps 4.5:1 contrast over every part of the picture. The
// slider can make the picture fainter than that limit, never stronger.
var wallpaperState = { dataUrl: '', strength: 50, pixels: null, minOpacity: 1 };
function colorToRgb(value) {
  const v = String(value || '').trim();
  if (!v || typeof document.createElement !== 'function') return null;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext && canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  canvas.width = canvas.height = 1;
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = '#000';
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, 1, 1);
  const d = ctx.getImageData(0, 0, 1, 1).data;
  return [d[0], d[1], d[2]];
}
function relLuminance(rgb) {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
}
function contrastRatio(a, b) {
  const x = relLuminance(a), y = relLuminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
// Lowest pane opacity (0..1) where each text colour keeps `ratio` over every
// sampled patch of the picture. A colour that fails on the solid pane too is a
// theme matter, not a wallpaper one, so it is left out of the judgement.
function readableOpacity(pixels, pane, texts, ratio = 4.5) {
  const judged = texts.filter((t) => contrastRatio(t, pane) >= ratio);
  if (!pixels || !pixels.length || !judged.length) return 1;
  const ok = (a) => pixels.every((p) => {
    const bg = [0, 1, 2].map((i) => a * pane[i] + (1 - a) * p[i]);
    return judged.every((t) => contrastRatio(t, bg) >= ratio);
  });
  let lo = 0, hi = 1;
  if (ok(0)) return 0;
  for (let i = 0; i < 18; i++) { const mid = (lo + hi) / 2; if (ok(mid)) hi = mid; else lo = mid; }
  return Math.min(1, hi + 0.01);
}
function samplePicture(dataUrl) {
  return new Promise((resolve) => {
    if (typeof Image !== 'function') { resolve(null); return; }
    const img = new Image();
    img.onload = () => {
      try {
        const w = 64, h = 36;
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, w, h);
        const d = ctx.getImageData(0, 0, w, h).data;
        const pixels = [];
        for (let i = 0; i < d.length; i += 4) pixels.push([d[i], d[i + 1], d[i + 2]]);
        resolve(pixels);
      } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}
function setPaneFill(value) {
  const style = document.body.style;
  if (typeof style.setProperty !== 'function') return;
  if (value) style.setProperty('--glass-fill', value); else style.removeProperty('--glass-fill');
}
function themePaneColor() {
  setPaneFill('');
  const css = getComputedStyle(document.body);
  return colorToRgb(css.getPropertyValue('--glass-fill')) || colorToRgb(css.getPropertyValue('--color-background')) || [255, 255, 255];
}
function refreshWallpaper() {
  const layer = $('wallpaper');
  if (!wallpaperState.dataUrl) {
    document.body.classList.remove('has-wallpaper');
    setPaneFill('');
    if (layer) layer.style.backgroundImage = '';
    return;
  }
  const pane = themePaneColor();
  const css = getComputedStyle(document.body);
  const texts = ['--color-foreground', '--color-muted-fg', '--color-primary'].map((name) => colorToRgb(css.getPropertyValue(name))).filter(Boolean);
  wallpaperState.minOpacity = wallpaperState.pixels ? readableOpacity(wallpaperState.pixels, pane, texts) : 1;
  const shown = Math.max(0, Math.min(100, wallpaperState.strength)) / 100;
  const opacity = 1 - shown * (1 - wallpaperState.minOpacity);
  setPaneFill(`rgb(${pane[0]} ${pane[1]} ${pane[2]} / ${opacity.toFixed(3)})`);
  if (layer) layer.style.backgroundImage = `url("${wallpaperState.dataUrl}")`;
  document.body.classList.add('has-wallpaper');
}
function renderWallpaperSettings(message) {
  const has = !!wallpaperState.dataUrl;
  const preview = $('wallpaper-preview');
  if (preview) { preview.hidden = !has; if (has) preview.src = wallpaperState.dataUrl; else preview.removeAttribute?.('src'); }
  const empty = $('wallpaper-empty'); if (empty) empty.hidden = has;
  $('btn-wallpaper-clear').disabled = !has;
  const slider = $('wallpaper-strength');
  slider.disabled = !has;
  slider.value = String(wallpaperState.strength);
  // With a picture set, its own slider decides how see-through the panels are.
  const glass = $('glass-opacity');
  if (glass) glass.disabled = has;
  const glassHint = $('glass-opacity-hint');
  if (glassHint) glassHint.textContent = has ? 'Your wallpaper sets how see-through the panels are. Use the wallpaper slider below.' : 'Lower lets more of the background through the panels.';
  const status = $('wallpaper-status');
  if (message) status.textContent = message;
  else if (!has) status.textContent = 'PNG, JPG or WebP, up to 20 MB. The picture is copied into Muse\'s folder on this computer and works with every theme.';
  else if (wallpaperState.minOpacity >= 0.97) status.textContent = 'This picture is busy or very bright, so it shows mainly between the panels. That keeps the text readable.';
  else status.textContent = 'Muse limits how much of the picture shows through the panels so text stays readable in this theme.';
}
async function useWallpaper(info) {
  wallpaperState.dataUrl = info && info.dataUrl ? String(info.dataUrl) : '';
  wallpaperState.strength = info && Number.isFinite(Number(info.strength)) ? Number(info.strength) : 50;
  wallpaperState.pixels = wallpaperState.dataUrl ? await samplePicture(wallpaperState.dataUrl) : null;
  refreshWallpaper();
  renderWallpaperSettings();
}
$('btn-wallpaper-choose').addEventListener('click', async () => {
  const button = $('btn-wallpaper-choose');
  button.disabled = true;
  renderWallpaperSettings('Opening the picture…');
  try {
    const res = await window.muse?.chooseWallpaper?.();
    if (res && res.ok && res.wallpaper) await useWallpaper(res.wallpaper);
    else if (res && res.cancelled) renderWallpaperSettings();
    else renderWallpaperSettings(`Could not use that picture: ${(res && res.error) || 'unknown error'}`);
  } catch (e) { renderWallpaperSettings(`Could not use that picture: ${e.message || e}`); }
  finally { button.disabled = false; }
});
$('btn-wallpaper-clear').addEventListener('click', async () => {
  try {
    const res = await window.muse?.clearWallpaper?.();
    if (res && res.ok === false) { renderWallpaperSettings(`Could not remove the picture: ${res.error}`); return; }
    await useWallpaper(null);
    renderWallpaperSettings('Picture removed. The theme background is back.');
  } catch (e) { renderWallpaperSettings(`Could not remove the picture: ${e.message || e}`); }
});
$('wallpaper-strength').addEventListener('input', () => {
  wallpaperState.strength = Number($('wallpaper-strength').value) || 0;
  refreshWallpaper();
});
$('wallpaper-strength').addEventListener('change', () => {
  try { window.muse?.setWallpaperStrength?.(wallpaperState.strength); } catch {}
});
try {
  window.muse?.getWallpaper?.().then((res) => { if (res && res.ok && res.wallpaper) useWallpaper(res.wallpaper); }).catch(() => {});
} catch {}

const THEMES = ['instrument', 'instrument-night', 'light', 'dark', 'krishna', 'win7', 'retro', 'shiva'];
const THEME_LABELS = { instrument: 'Instrument', 'instrument-night': 'Instrument Night', light: 'Light', dark: 'Dark', krishna: 'Krishna', win7: 'Windows 7', retro: 'Retro', shiva: 'Shiva' };
const INSTRUMENT_THEMES = ['instrument', 'instrument-night'];
const DENSITIES = ['comfortable', 'dense'];
let currentDensity = 'comfortable';
function applyDensity(name) {
  currentDensity = DENSITIES.includes(name) ? name : 'comfortable';
  document.body.setAttribute('data-density', currentDensity);
  for (const b of document.querySelectorAll('[data-density-pick]')) {
    b.setAttribute('aria-pressed', String(b.dataset.densityPick === currentDensity));
  }
}
function syncDensityPanel(name) {
  const panel = $('instrument-density');
  if (panel) panel.hidden = !INSTRUMENT_THEMES.includes(name);
}
function applyTheme(name) {
  if (name === 'light') document.body.removeAttribute('data-theme');
  else document.body.setAttribute('data-theme', name);
  for (const b of document.querySelectorAll('[data-theme-pick]')) {
    b.setAttribute('aria-checked', String(b.dataset.themePick === name));
  }
  syncDensityPanel(name);
  if (typeof window.__museShaderRefresh === 'function') window.__museShaderRefresh();
  // Pane and text colours changed: work out the picture's limit again.
  refreshWallpaper();
}
let currentTheme = document.body.dataset?.theme || 'instrument';
function setTheme(name, quiet = false) {
  if (!THEMES.includes(name)) name = 'instrument';
  currentTheme = name;
  try { window.muse?.setAppearance?.(name, currentDensity); } catch {}
  if (!quiet) {
    // Brief cross-fade of every themed surface so switching feels like one
    // continuous space instead of a hard repaint.
    document.body.classList.add('theme-anim');
    setTimeout(() => document.body.classList.remove('theme-anim'), 420);
  }
  applyTheme(name);
}
function setDensity(name) {
  if (!DENSITIES.includes(name)) name = 'comfortable';
  applyDensity(name);
  try { window.muse?.setAppearance?.(currentTheme, currentDensity); } catch {}
}
applyTheme(currentTheme);   // sync the swatches with the boot default
applyDensity(currentDensity);
// Restore the saved appearance once the main process answers; silently.
try {
  window.muse?.getAppearance?.().then((r) => {
    if (!r || !r.ok) return;
    if (DENSITIES.includes(r.density)) applyDensity(r.density);
    if (THEMES.includes(r.theme) && r.theme !== currentTheme) setTheme(r.theme, true);
  }).catch(() => {});
} catch {}
for (const b of document.querySelectorAll('[data-theme-pick]')) {
  b.addEventListener('click', () => setTheme(b.dataset.themePick));
}
for (const b of document.querySelectorAll('[data-density-pick]')) {
  b.addEventListener('click', () => setDensity(b.dataset.densityPick));
}
function cycleTheme() {
  const next = THEMES[(THEMES.indexOf(currentTheme) + 1) % THEMES.length];
  setTheme(next);
}

/* ---------- the menu bar ---------- */
/* A menu bar is the flattest interface a desktop tool can have: every command
   is one query away and nothing hides behind a gesture. Each entry maps to a
   function that already exists, so the menu can never drift from the app. */
const MENUS = {
  workspace: () => [
    { label: 'New session', hint: 'Ctrl N', run: () => newSession() },
    { label: 'Search actions', hint: 'Ctrl K', run: () => openPalette() },
    { sep: true },
    { label: 'Attach a folder', run: () => $('btn-project').click() },
    { label: 'Show or hide advanced tools', run: () => setAdvancedView(!advancedView, true) },
    { label: 'Leave the folder', run: () => $('btn-leave-project').click(), when: () => !$('btn-leave-project').hidden },
    { sep: true },
    { label: 'Memory', run: () => openMemory() },
    { label: 'Boards', run: () => openDashboardView(selectedDashboardId) },
    { label: 'Pages', run: () => openPagesView() },
    { label: 'Answer style', run: () => showVoiceProfile() },
    { sep: true },
    { label: 'Settings', hint: 'Ctrl ,', run: () => openSettings() },
    { label: 'Your answer style rules', hint: 'Style', run: () => { void openStyleRules().catch(reportError); } },
  ],
  view: () => [
    { label: 'Appearance', heading: true },
    ...THEMES.map((t) => ({
      label: THEME_LABELS[t] || t,
      run: () => setTheme(t),
      checked: t === currentTheme,
    })),
    { sep: true },
    { label: 'Right panel', run: () => setWorkbenchCollapsed(!$('workbench').classList.contains('collapsed')), checked: !$('workbench').classList.contains('collapsed') },
    { label: 'Focus mode', run: () => toggleFocus(), checked: document.body.classList.contains('focus-mode') },
    { sep: true },
    { label: 'Export transcript', hint: 'Ctrl ⇧ E', run: () => exportTranscript() },
  ],
  window: () => [
    { label: 'Reload window', run: () => window.muse?.windowReload?.() },
    { label: 'Developer tools', run: () => window.muse?.windowDevTools?.() },
    { sep: true },
    { label: 'Zoom in', run: () => window.muse?.windowZoom?.('in') },
    { label: 'Zoom out', run: () => window.muse?.windowZoom?.('out') },
    { label: 'Reset zoom', run: () => window.muse?.windowZoom?.('reset') },
  ],
};
const menubarPop = $('menubar-pop');
let openMenu = null;
function closeMenubar() {
  menubarPop.hidden = true;
  menubarPop.textContent = '';
  for (const b of document.querySelectorAll('.menubar-item')) b.setAttribute('aria-expanded', 'false');
  openMenu = null;
}
function buildMenubar(menu) {
  menubarPop.textContent = '';
  for (const item of MENUS[menu]()) {
    if (item.sep) {
      const hr = document.createElement('div');
      hr.className = 'menubar-sep';
      hr.setAttribute('role', 'separator');
      menubarPop.append(hr);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'menubar-entry';
    b.setAttribute('role', 'menuitem');
    if (item.heading) b.classList.add('is-heading');
    if (item.checked) b.setAttribute('aria-checked', 'true');
    const text = document.createElement('span');
    text.textContent = item.label;
    b.append(text);
    if (item.hint) { const h = document.createElement('em'); h.textContent = item.hint; b.append(h); }
    b.addEventListener('click', () => { closeMenubar(); item.run(); });
    menubarPop.append(b);
  }
  menubarPop.hidden = false;
  const btn = document.querySelector(`.menubar-item[data-menu="${menu}"]`);
  if (btn) {
    btn.setAttribute('aria-expanded', 'true');
    const r = btn.getBoundingClientRect();
    menubarPop.style.left = `${Math.round(r.left)}px`;
    menubarPop.style.top = `${Math.round(r.bottom + 6)}px`;
  }
}
for (const b of document.querySelectorAll('.menubar-item')) {
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = b.dataset.menu;
    if (openMenu === menu) { closeMenubar(); return; }
    openMenu = menu;
    buildMenubar(menu);
  });
  b.addEventListener('mouseenter', () => { if (openMenu && openMenu !== b.dataset.menu) { openMenu = b.dataset.menu; buildMenubar(openMenu); } });
}
window.addEventListener('click', (e) => { if (openMenu && !e.target?.closest?.('.menubar')) closeMenubar(); });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && openMenu) { closeMenubar(); } });
try { $('btn-command-menubar')?.addEventListener('click', openPalette); } catch {}

/* ---------- the greeting ---------- */
/* The empty screen knows who is sitting at it. The name comes from the OS
   account and stays on this machine. */
let userName = '';
try {
  window.muse?.getWho?.().then((r) => {
    if (r && r.ok && r.name) {
      userName = r.name;
      const t = document.getElementById('empty-title');
      if (t) t.textContent = `Good to see you, ${r.name}. What is next?`;
      const acct = document.getElementById('rail-account-name');
      if (acct) acct.textContent = r.name;
    }
  }).catch(() => {});
} catch {}
function exportTranscript() {
  if (!transcriptMessages.length) { addSysNote('Nothing to export yet. Start a conversation first.'); return; }
  const text = '# Muse transcript\n\n' + transcriptMessages.map(m => `## ${m.role === 'user' ? 'You' : 'Muse'}\n\n${m.text}`).join('\n\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = 'muse-transcript.md'; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
$('btn-workspace').addEventListener('click', () => input.focus());
function closeMobileHistory() {
  document.body.classList.remove('mobile-history-open');
  $('btn-history').setAttribute('aria-expanded', 'false');
}
const narrowLayout = () => typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 530px)').matches;
function setHistoryHidden(hidden, remember = false) {
  document.body.classList.toggle('history-hidden', hidden);
  $('btn-history').setAttribute('aria-expanded', String(!hidden));
  $('btn-history').title = hidden ? 'Show left panel (Ctrl B)' : 'Hide left panel (Ctrl B)';
  if (remember) { try { window.muse?.setLayout?.({ leftHidden: hidden }); } catch {} }
}
function toggleHistory() {
  if (narrowLayout()) {
    const open = document.body.classList.toggle('mobile-history-open');
    $('btn-history').setAttribute('aria-expanded', String(open));
    if (open) $('session-search').focus();
    return;
  }
  setHistoryHidden(!document.body.classList.contains('history-hidden'), true);
}
$('btn-history').addEventListener('click', toggleHistory);
window.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') { e.preventDefault(); toggleHistory(); }
});
$('history-backdrop').addEventListener('click', closeMobileHistory);
window.addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.classList.contains('mobile-history-open')) { closeMobileHistory(); $('btn-history').focus(); } });
$('btn-focus').addEventListener('click', toggleFocus);
$('btn-export').addEventListener('click', exportTranscript);

/* ---------- project scope ---------- */
async function refreshProject() {
  try {
    const res = await window.muse.getProjectScope();
    const p = res && res.ok ? res.project : null;
    activeProjectId = res && res.ok ? (res.projectId || null) : null;
    const short = p ? p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '';
    const btn = $('btn-project');
    btn.textContent = p ? short : 'Attach folder';
    btn.title = p ? `Working folder: ${p}` : 'Choose the folder Muse should work in';
    const folderLabel = $('composer-project-label');
    if (folderLabel) folderLabel.textContent = p ? short : 'Choose a folder to work in';
    const folderBtn = $('composer-project');
    if (folderBtn) { folderBtn.title = p ? `Working folder: ${p}. Click to change it.` : 'Choose the folder Muse should work in'; folderBtn.classList.toggle('has-folder', !!p); }
    $('btn-normal-chat').setAttribute('aria-pressed', String(!activeProjectId));
    $('btn-leave-project').hidden = !p && !activeProjectId;
    const pathEl = $('project-path');
    if (pathEl) pathEl.value = p || '';
    if (window.muse.listProjects) { projectCache = await window.muse.listProjects(); renderProjects(); }
    renderSessions();
  } catch { /* project surface optional */ }
}
window.muse?.onProjectChange?.(() => { void refreshProject(); });
async function pickProject() {
  if (busy || loadingSession || currentApproval) { addSysNote('Finish the current task before changing the project.', true); return; }
  const res = await window.muse.browseProject();
  if (!res || (!res.ok && res.error !== 'cancelled')) { addSysNote(`project: ${res && res.error || 'could not set folder'}`, true); return; }
  if (res.ok) {
    wbEvent('Folder: ' + (res.project || 'none'));
    addSysNote(`Working in ${res.project}. Muse can read files here without asking.`);
  }
  refreshProject();
}
$('btn-project').addEventListener('click', pickProject);
const pb = $('btn-project-browse');
if (pb) pb.addEventListener('click', pickProject);
async function leaveProject() {
  projectHomeVisible = false;
  if (busy || loadingSession || currentApproval) { addSysNote('Finish the current task before leaving the project.', true); return; }
  try {
    const res = window.muse.selectProject ? await window.muse.selectProject(null) : await window.muse.setProjectScope(null);
    if (!res || !res.ok) throw new Error(res && res.error || 'Could not leave project');
    await newSession();
    await refreshProject();
    wbEvent('Left the folder: general chat');
  } catch (e) { reportError(e); }
}
$('btn-leave-project').addEventListener('click', leaveProject);
const pc = $('btn-project-clear');
if (pc) pc.addEventListener('click', leaveProject);
// Re-embed stored memories whose embedding pin changed (new key, new model,
// new dimension). Without it the old vectors stay invisible to recall.
async function reindexMemory() {
  if (busy || loadingSession || currentApproval) { addSysNote('Finish the current task before re-indexing memory.', true); return; }
  if (!window.muse.memoryReindex) return;
  setBusy(true);
  addSysNote('re-embedding stored memories for the current embedding model...', false, 'mem');
  try {
    const res = await window.muse.memoryReindex();
    if (!res || !res.ok) { addSysNote(`memory re-index failed: ${String(res && res.error || 'unknown error')}`, true); return; }
    addSysNote(res.reindexed
      ? `re-indexed ${res.reindexed} memories (${res.embedded} embedded now, ${res.pending || 0} still pending${res.quarantined ? `, ${res.quarantined} quarantined` : ''})`
      : 'every stored memory already matches the current embedding model - nothing to re-index', false, 'mem');
    if (res.quarantined && res.note) addSysNote(res.note, true);
  } catch (e) { reportError(e); }
  finally { setBusy(false); refreshStatus(); }
}

// Research settings: the API key is written straight to the OS encrypted
// vault by the main process - it is never stored in the renderer, never put
// in web storage, and never echoed back into the transcript.
async function refreshResearchSettings() {
  const keyEl = $('research-s2-key');
  const stateEl = $('research-key-state');
  const mailEl = $('research-oa-mail');
  if (!keyEl || !window.muse.researchStatus) return;
  try {
    const st = await window.muse.researchStatus();
    keyEl.value = '';
    keyEl.placeholder = st && st.key_set ? '•••••••• · key saved' : 'Optional';
    if (stateEl) {
      stateEl.textContent = st && st.key_set
        ? 'Key saved securely - Muse uses it automatically for scholarly search.'
        : 'No key saved. Muse uses the free pools, which are often rate limited.';
    }
    if (mailEl && st && st.openalex_mailto) mailEl.value = st.openalex_mailto;
  } catch (e) { reportError(e); }
}
async function saveResearchSettings(clearKey) {
  const keyEl = $('research-s2-key');
  const mailEl = $('research-oa-mail');
  const note = $('research-save-note');
  if (!window.muse.researchSave) return;
  try {
    const patch = {
      openalex_mailto: mailEl ? mailEl.value.trim() : '',
    };
    if (clearKey) patch.semantic_scholar_api_key = '';
    else if (keyEl && keyEl.value.trim()) patch.semantic_scholar_api_key = keyEl.value.trim();
    const res = await window.muse.researchSave(patch);
    if (!res || !res.ok) { if (note) note.textContent = String(res && res.error || 'could not save'); return; }
    if (note) note.textContent = clearKey ? 'Key removed.' : 'Saved.';
    await refreshResearchSettings();
  } catch (e) { reportError(e); }
}
const brs = $('btn-research-save');
if (brs) brs.addEventListener('click', () => saveResearchSettings(false));
const brc = $('btn-research-clear');
if (brc) brc.addEventListener('click', () => saveResearchSettings(true));

function renderProjects() {
  const list = $('projects-list'); list.replaceChildren();
  const query = $('project-search').value.trim().toLowerCase();
  for (const p of projectCache.filter(p => !!p.archived === showArchivedProjects && p.name.toLowerCase().includes(query))) {
    const chats = sessionCache.filter(s => s.projectId === p.id);
    const open = p.id === activeProjectId || expandedProjects.has(p.id);
    const branch = document.createElement('div'); branch.className = 'project-branch' + (p.id === activeProjectId ? ' selected' : '');
    const row = document.createElement('div'); row.className = 'project-tree-row';
    const toggle = document.createElement('button'); toggle.className = 'project-tree-toggle' + (open ? ' open' : '');
    toggle.setAttribute('aria-label', (open ? 'Collapse ' : 'Expand ') + p.name);
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chevron.setAttribute('viewBox', '0 0 24 24'); chevron.setAttribute('aria-hidden', 'true');
    const cp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    cp.setAttribute('d', 'm9 6 6 6-6 6');
    chevron.append(cp);
    toggle.append(chevron);
    toggle.addEventListener('click', guarded(() => {
      if (expandedProjects.has(p.id)) expandedProjects.delete(p.id); else expandedProjects.add(p.id);
      renderProjects();
    }));
    const button = document.createElement('button'); button.className = 'project-tree-name';
    const folder = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    folder.setAttribute('viewBox', '0 0 24 24'); folder.setAttribute('aria-hidden', 'true');
    const fp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    fp.setAttribute('d', 'M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2.5h7A1.5 1.5 0 0 1 19 10v7a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 3 17z');
    folder.append(fp);
    const pname = document.createElement('span'); pname.textContent = p.name;
    button.append(folder, pname);
    button.title = p.folder || 'Open project overview'; button.addEventListener('click', guarded(() => openProject(p.id)));
    const count = document.createElement('span'); count.className = 'project-tree-count'; count.textContent = String(chats.length);
    const plus = document.createElement('button'); plus.className = 'project-tree-new'; plus.textContent = '+'; plus.setAttribute('aria-label','New chat in '+p.name);
    plus.addEventListener('click', guarded(() => p.id === activeProjectId ? newSession() : openProject(p.id, true)));
    row.append(toggle,button,count,plus); branch.append(row);
    if(open) for(const chat of chats.slice(0,6)) {
      const child=document.createElement('button');child.className='project-child'+(chat.id===activeSessionId?' current':'');
      const ct=document.createElement('span');ct.className='t';ct.textContent=chat.title||'Untitled';
      const cw=document.createElement('span');cw.className='when';cw.textContent=relTimeOf(chat);
      child.append(ct,cw);
      child.title=chat.title||'Untitled';
      child.addEventListener('click',guarded(()=>loadSession(chat)));branch.append(child);
    }
    list.append(branch);
  }
  const section = $('pinned-section');
  if (section) section.hidden = !projectCache.length && !query && !showArchivedProjects;
  if(!list.children.length){const note=document.createElement('p');note.className='hint';note.textContent=query?'No matching projects':'No archived projects';list.append(note);}
}
function renderProjectHome() {
  if(!projectHomeVisible)return;
  const p=projectCache.find(p=>p.id===activeProjectId);if(!p)return;
  transcript.replaceChildren();
  const home=document.createElement('section');home.id='project-home';home.className='project-home';
  const top=document.createElement('div');top.className='project-home-top';
  const emblem=document.createElement('div');emblem.className='project-emblem';emblem.textContent='▱';
  const heading=document.createElement('div');const title=document.createElement('h1');title.textContent=p.name;
  const desc=document.createElement('p');desc.className='project-home-description';desc.textContent=p.description||'A dedicated space for this project’s conversations and instructions.';heading.append(title,desc);top.append(emblem,heading);
  const actions=document.createElement('div');actions.className='project-home-actions';
  for(const [label,fn,primary] of [['New conversation',newSession,true],['Project settings',()=>editProject(p.id),false],['Attach folder',pickProject,false]]){const b=document.createElement('button');b.textContent=label;if(primary)b.className='btn-primary';b.addEventListener('click',guarded(fn));actions.append(b);}
  const context=document.createElement('div');context.className='project-context';
  for(const [label,value] of [['Working folder',p.folder||'No folder attached. Chat works without file access.'],['Shared instructions',p.instructions||'No instructions yet. Add conventions and goals in Project settings.']]){const cell=document.createElement('div'),k=document.createElement('strong'),v=document.createElement('p');k.textContent=label;v.textContent=value.length>240?value.slice(0,240)+'…':value;cell.append(k,v);context.append(cell);}
  const label=document.createElement('h2');label.className='project-conversation-heading';label.textContent='Conversations';
  const search=document.createElement('input');search.className='project-chat-search';search.type='search';search.placeholder='Search conversations in this project';search.setAttribute('aria-label',search.placeholder);
  const rows=document.createElement('div');
  const draw=()=>{rows.replaceChildren();const chats=sessionCache.filter(s=>s.projectId===p.id&&(s.title||'').toLowerCase().includes(search.value.toLowerCase()));for(const c of chats){const b=document.createElement('button');b.className='project-conversation';const t=document.createElement('span'),meta=document.createElement('small');t.textContent=c.title;meta.textContent=c.updatedAt?new Date(c.updatedAt).toLocaleDateString():'';b.append(t,meta);b.addEventListener('click',guarded(()=>loadSession(c)));rows.append(b);}if(!chats.length){const n=document.createElement('p');n.className='hint';n.textContent=search.value?'No matching conversations.':'No conversations yet. Start one above.';rows.append(n);}};
  search.addEventListener('input',draw);draw();home.append(top,actions,context,label,search,rows);transcript.append(home);
}
// Every project on one page: find one, open it, or start a new one.
async function renderProjectsView() {
  if (!projectsViewVisible) return;
  stashChat();
  transcript.replaceChildren();
  const home = document.createElement('section');
  home.id = 'projects-home'; home.className = 'dashboards-home projects-home';
  const h = document.createElement('h1'); h.textContent = 'Projects';
  const hint = document.createElement('p'); hint.className = 'dash-hint';
  hint.textContent = 'A project keeps its own conversations, working folder and instructions together.';
  const loading = document.createElement('p'); loading.className = 'dash-hint'; loading.textContent = 'Loading your projects…';
  home.append(h, hint, loading);
  transcript.append(home);
  const scroller = $('mainlog');
  if (scroller) scroller.scrollTop = 0;

  let list = null, listError = null;
  try { list = window.muse.listProjects ? await window.muse.listProjects() : projectCache; } catch (err) { listError = err; }
  if (!projectsViewVisible) return;
  home.replaceChildren(h, hint);
  if (listError || !Array.isArray(list)) {
    home.append(viewError('Could not read your projects. Nothing was changed.', listError || new Error('no project list'), () => renderProjectsView()));
    return;
  }
  projectCache = list; renderProjects();

  const create = document.createElement('form'); create.className = 'projects-create';
  const nameLabel = document.createElement('label'); nameLabel.htmlFor = 'projects-new-name'; nameLabel.textContent = 'New project';
  const nameRow = document.createElement('div'); nameRow.className = 'projects-create-row';
  const name = document.createElement('input'); name.id = 'projects-new-name'; name.type = 'text'; name.maxLength = 80; name.placeholder = 'Name, for example Website redesign'; name.autocomplete = 'off';
  const make = document.createElement('button'); make.type = 'submit'; make.className = 'primary'; make.textContent = 'Create project';
  const createError = document.createElement('p'); createError.className = 'projects-create-error'; createError.setAttribute('role', 'alert');
  nameRow.append(name, make); create.append(nameLabel, nameRow, createError);
  name.addEventListener('input', () => { createError.textContent = ''; name.setAttribute('aria-invalid', 'false'); });
  create.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || loadingSession || currentApproval) { createError.textContent = 'Finish the current task first.'; return; }
    const value = name.value.trim();
    if (!value) { createError.textContent = 'Enter a project name.'; name.setAttribute('aria-invalid', 'true'); name.focus(); return; }
    make.disabled = true; make.textContent = 'Creating…';
    try {
      const res = await window.muse.createProject(value);
      if (!res || !res.ok) throw Error(res && res.error || 'Could not create project');
      projectsViewVisible = false; await openProject(res.record.id);
    } catch (error) { createError.textContent = error.message || 'Could not create project'; }
    finally { make.disabled = false; make.textContent = 'Create project'; }
  });

  const active = list.filter(p => !p.archived);
  const archived = list.filter(p => p.archived);
  let showArchived = false;
  const search = document.createElement('input'); search.type = 'search'; search.className = 'project-chat-search';
  search.placeholder = 'Search projects'; search.setAttribute('aria-label', 'Search projects');
  const rows = document.createElement('div'); rows.className = 'projects-rows';
  const archivedToggle = document.createElement('button'); archivedToggle.type = 'button'; archivedToggle.className = 'projects-archived-toggle';
  archivedToggle.hidden = !archived.length;
  const draw = () => {
    rows.replaceChildren();
    archivedToggle.textContent = showArchived ? 'Show active projects' : `Show archived (${archived.length})`;
    archivedToggle.setAttribute('aria-pressed', String(showArchived));
    const q = search.value.trim().toLowerCase();
    const shown = (showArchived ? archived : active).filter(p => !q || p.name.toLowerCase().includes(q) || String(p.description || '').toLowerCase().includes(q));
    for (const p of shown) {
      const chats = sessionCache.filter(s => s.projectId === p.id);
      const row = document.createElement('button'); row.type = 'button';
      row.className = 'projects-row' + (p.id === activeProjectId ? ' current' : '');
      if (p.id === activeProjectId) row.setAttribute('aria-current', 'true');
      const title = document.createElement('span'); title.className = 'projects-row-name'; title.textContent = p.name;
      if (p.id === activeProjectId) { const now = document.createElement('span'); now.className = 'projects-row-now'; now.textContent = 'Open now'; title.append(now); }
      const desc = document.createElement('span'); desc.className = 'projects-row-desc';
      desc.textContent = p.description || 'No description';
      const meta = document.createElement('span'); meta.className = 'projects-row-meta';
      const folder = p.folder ? String(p.folder).replace(/[\\/]+$/, '').split(/[\\/]/).pop() : 'No folder';
      meta.textContent = `${chats.length} ${chats.length === 1 ? 'conversation' : 'conversations'} · ${folder}` + (chats[0] ? ` · last ${relTimeOf(chats[0])}` : '');
      if (p.folder) meta.title = p.folder;
      row.append(title, desc, meta);
      row.addEventListener('click', guarded(async () => { projectsViewVisible = false; await openProject(p.id); }));
      rows.append(row);
    }
    if (!shown.length) {
      const note = document.createElement('p'); note.className = 'dash-hint projects-empty';
      note.textContent = q ? 'No project matches that search.'
        : showArchived ? 'No archived projects.'
        : 'No projects yet. Create one above to keep a piece of work, its folder and its conversations together.';
      rows.append(note);
    }
  };
  search.addEventListener('input', draw);
  archivedToggle.addEventListener('click', () => { showArchived = !showArchived; draw(); });
  const tools = document.createElement('div'); tools.className = 'projects-tools';
  tools.append(search, archivedToggle);
  draw();
  home.append(create, tools, rows);
}
async function openProject(id, fresh = false) {
  if (busy || loadingSession || currentApproval) return;
  const res = await window.muse.selectProject(id);
  if (!res || !res.ok) throw Error(res && res.error || 'Could not open project');
  projectHomeVisible=false;await refreshProject();await refreshSessions();
  if(fresh){await newSession();return;}
  activeSessionId=null;transcriptMessages=[];showThinking(false);projectHomeVisible=true;
  $('crumb').textContent=res.name||'Project';renderProjectHome();
}
function editProject(id){
 if(busy||loadingSession||currentApproval)return;
 const p=projectCache.find(p=>p.id===id);if(!p)return;projectEditorId=id;
 $('edit-project-name').value=p.name;$('edit-project-description').value=p.description||'';$('edit-project-instructions').value=p.instructions||'';
 $('edit-project-folder').textContent=p.folder||'No folder attached';$('project-editor-error').textContent='';$('project-editor-archive').textContent=p.archived?'Restore project':'Archive project';
 $('project-editor').showModal();$('edit-project-name').focus();
}
$('project-editor-close').addEventListener('click',()=>$('project-editor').close());
$('project-editor-form').addEventListener('submit',guarded(async e=>{
 e.preventDefault();if(busy||loadingSession||currentApproval)return;
 const res=await window.muse.updateProject(projectEditorId,{name:$('edit-project-name').value,description:$('edit-project-description').value,instructions:$('edit-project-instructions').value});
 if(!res||!res.ok){$('project-editor-error').textContent=res&&res.error||'Could not save';return;}
 $('project-editor').close();await refreshProject();if(projectHomeVisible)renderProjectHome();
}));
$('edit-project-browse').addEventListener('click',guarded(async()=>{await pickProject();const r=await window.muse.getProjectScope();$('edit-project-folder').textContent=r.project||'No folder attached';}));
$('project-editor-archive').addEventListener('click',guarded(async()=>{
 if(busy||loadingSession||currentApproval)return;const p=projectCache.find(p=>p.id===projectEditorId);if(!p)return;
 const res=await window.muse.updateProject(p.id,{archived:!p.archived});if(!res||!res.ok){$('project-editor-error').textContent=res&&res.error||'Could not archive';return;}
 $('project-editor').close();if(!p.archived)await leaveProject();await refreshProject();
}));
$('project-search').addEventListener('input',renderProjects);
$('btn-archived-projects').addEventListener('click',()=>{showArchivedProjects=!showArchivedProjects;$('btn-archived-projects').setAttribute('aria-pressed',String(showArchivedProjects));$('btn-archived-projects').textContent=showArchivedProjects?'Show active projects':'Show archived projects';renderProjects();});
$('btn-normal-chat').addEventListener('click', leaveProject);
function closeProjectCreate() {
  $('project-create').hidden = true; $('btn-create-project').setAttribute('aria-expanded', 'false');
  $('project-create-error').textContent = ''; $('btn-create-project').focus();
}
$('btn-create-project').addEventListener('click', () => {
  if (busy || loadingSession || currentApproval) return;
  $('project-create').hidden = false; $('btn-create-project').setAttribute('aria-expanded', 'true'); $('project-name').focus();
});
$('btn-project-create-cancel').addEventListener('click', closeProjectCreate);
$('project-create').addEventListener('keydown', event => { if (event.key === 'Escape' && !$('btn-project-create-save').disabled) closeProjectCreate(); });
$('project-name').addEventListener('input', () => { $('project-create-error').textContent = ''; $('project-name').setAttribute('aria-invalid', 'false'); });
$('project-create').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || loadingSession || currentApproval) return;
  const name = $('project-name').value.trim();
  if (!name) { $('project-create-error').textContent = 'Enter a project name.'; $('project-name').setAttribute('aria-invalid', 'true'); $('project-name').focus(); return; }
  const save = $('btn-project-create-save'); if (save.disabled) return;
  save.disabled = $('btn-project-create-cancel').disabled = true; save.textContent = 'Creating…';
  try {
    const res = await window.muse.createProject(name);
    if (!res || !res.ok) throw Error(res && res.error || 'Could not create project');
    $('project-name').value = ''; closeProjectCreate(); await openProject(res.record.id);
  } catch (error) { $('project-create-error').textContent = error.message || 'Could not create project'; }
  finally { save.disabled = $('btn-project-create-cancel').disabled = false; save.textContent = 'Create project'; }
});
const commands = [['New session', newSession, 'Ctrl N'], ['Open settings', openSettings, 'Ctrl ,'], ['Open memory', openMemory, ''], ['Toggle focus mode', toggleFocus, ''], ['Export transcript as Markdown', exportTranscript, 'Ctrl ⇧ E'], ['Focus composer', () => input.focus(), ''], ['Cycle appearance', cycleTheme, ''], ['Appearance: Instrument', () => setTheme('instrument'), ''], ['Appearance: Instrument Night', () => setTheme('instrument-night'), ''], ['Toggle instrument density', () => setDensity(currentDensity === 'dense' ? 'comfortable' : 'dense'), ''], ['Appearance: Light', () => setTheme('light'), ''], ['Appearance: Dark', () => setTheme('dark'), ''], ['Appearance: Krishna', () => setTheme('krishna'), ''], ['Toggle left panel', toggleHistory, 'Ctrl B'], ['Toggle right panel', () => setWorkbenchCollapsed(!$('workbench').classList.contains('collapsed'), true), ''], ['Open activity panel', () => { setWorkbenchCollapsed(false); const tab = $('wb-tab-activity'); if (tab) tab.click(); }, ''], ['Open dashboards', () => openDashboardView(selectedDashboardId), ''], ['Open visual pages', () => openPagesView(), ''], ['Add SQLite data source', addSqliteDataSource, ''], ['Show answer-style profile', showVoiceProfile, ''], ['Learn my style from all local chats', learnMyStyle, ''], ['Recalibrate answer style', recalibrateVoice, ''], ['Reset answer-style profile', resetVoiceProfile, ''], ['Research a topic (brief)', () => { closePalette(); input.value = '/research '; input.focus(); autosize(); }, ''], ['Apply the design rulebook (antislop)', () => { closePalette(); input.value = '/antislop '; input.focus(); autosize(); }, ''], ['Re-index memory for the current embedding model', () => { closePalette(); reindexMemory(); }, ''], ['Show answer feedback', showAnswerFeedback, ''], ['Reset answer feedback', resetAnswerFeedback, '']];
let paletteReturnFocus = null;
function closePalette() { $('palette').classList.remove('active'); if (paletteReturnFocus) paletteReturnFocus.focus(); }
function renderCommands() {
  const wrap = $('palette-results'); wrap.replaceChildren();
  const matches = commands.filter(([label]) => label.toLowerCase().includes($('palette-query').value.toLowerCase()));
  for (const [label, action, keys] of matches) {
    const b = document.createElement('button');
    const span = document.createElement('span');
    span.textContent = label;
    b.append(span);
    if (keys) { const k = document.createElement('kbd'); k.textContent = keys; b.append(k); }
    b.addEventListener('click', guarded(() => { closePalette(); return action(); }));
    wrap.append(b);
  }
  if (!matches.length) wrap.textContent = 'No matching commands.';
}
function openPalette() {
  if (settingsOpen || memOpen) return;
  paletteReturnFocus = document.activeElement; $('palette').classList.add('active'); $('palette-query').value = ''; renderCommands(); $('palette-query').focus();
}
$('btn-command').addEventListener('click', openPalette);
$('palette-query').addEventListener('input', renderCommands);
$('palette-query').addEventListener('keydown', e => { if (e.key === 'Enter') { const first = $('palette-results').querySelector('button'); if (first) first.click(); } if (e.key === 'ArrowDown') { e.preventDefault(); const first = $('palette-results').querySelector('button'); if (first) first.focus(); } });
$('palette').addEventListener('click', e => { if (e.target === $('palette')) closePalette(); });
window.addEventListener('keydown', e => {
  const paletteOpen = $('palette').classList.contains('active');
  if (e.key === 'Escape' && paletteOpen) closePalette();
  const dialog = paletteOpen ? $('palette-dialog') : settingsOpen ? $('settings') : memOpen ? $('mem-drawer') : null;
  if (e.key === 'Tab' && dialog) {
    const nodes = [...dialog.querySelectorAll('button,input,textarea,select,[tabindex="0"]')].filter(n => !n.disabled && !n.closest('[hidden]'));
    const first = nodes[0], last = nodes[nodes.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  if ($('project-editor').open) return;
  if (!(e.ctrlKey || e.metaKey)) return;
  if (e.key.toLowerCase() === 'k') { e.preventDefault(); paletteOpen ? closePalette() : openPalette(); }
  if (!dialog && e.key.toLowerCase() === 'n') { e.preventDefault(); newSession(); }
  if (!dialog && e.shiftKey && e.key.toLowerCase() === 'e') { e.preventDefault(); exportTranscript(); }
});


/* ---------- antislop rules (/antislop [group|off]) ---------- */
const ANTISLOP_LABELS = {
  'antislop': 'core filter',
  'antislop-ui': 'UI / visual',
  'antislop-copywriting': 'copy & text',
  'antislop-human': 'people & accessibility',
  'antislop-layoutmobile': 'layout & mobile',
  'antislop-code': 'code comments',
};

async function applyAntislopRules(spec) {
  if (busy || loadingSession) { addSysNote('Finish the current task before changing the rules.', true); return; }
  try {
    const res = await window.muse.antislopApply(spec);
    if (!res || !res.ok) { addSysNote(`could not change the rules: ${String(res && res.error || 'unknown error')}`, true); return; }
    const groups = res.groups || [];
    if (!groups.length) {
      addSysNote('antislop rules off - the next answer is unfiltered', false, 'mem');
      return;
    }
    const names = groups.map((id) => ANTISLOP_LABELS[id] || id);
    addSysNote(`antislop rules in force: ${names.join(' + ')} - they apply to everything you produce from here on`, false, 'mem');
  } catch (e) { reportError(e); }
}

/* ---------- skills and the / menu ---------- */
// Typing / at the start of the chat box lists the commands and every skill
// Muse can find. Picking a skill fills /<name>; sending it turns the skill on
// for the session, and any words after the name go to Muse as the task.
const SLASH_COMMANDS = [
  { cmd: 'research', label: '/research', detail: 'Write a research brief with sources. Add the topic after it.', fill: '/research ' },
  { cmd: 'antislop', label: '/antislop', detail: 'Turn on the design rulebook: ui, copy, human, mobile, code, all or off.', fill: '/antislop ' },
  { cmd: 'goal', label: '/goal', detail: 'Keep working until it is checked done. Add --check "npm test" to name the proof.', fill: '/goal ' },
  { cmd: 'remember', label: '/remember', detail: 'Save something about you that Muse uses in every chat.', fill: '/remember ' },
  { cmd: 'forget', label: '/forget', detail: 'Remove something from your personal memory.', fill: '/forget ' },
  { cmd: 'good', label: '/good', detail: 'Mark the last answer as good.', fill: '/good', send: true },
  { cmd: 'bad', label: '/bad', detail: 'Mark the last answer as bad.', fill: '/bad', send: true },
];
const SKILL_SOURCE = { bundled: 'Built in', user: 'Yours', project: 'This project', claude: 'Claude Code', cindy: 'Cindy' };
const SLASH_LIMIT = 60;
let skillCache = null;
let activeSkills = [];
let slashItems = [];
let slashIndex = 0;
let slashNote = '';

async function loadSkills(force) {
  if (skillCache && !force) return skillCache;
  try {
    const res = await window.muse.listSkills();
    skillCache = res && res.ok ? res.skills : [];
    activeSkills = res && res.ok ? res.active || [] : [];
  } catch { skillCache = []; }
  return skillCache;
}

function slashQuery() {
  const m = /^\/([\w.-]*)$/.exec(input.value);
  return m ? m[1].toLowerCase() : null;
}

async function updateSlashMenu() {
  const q = slashQuery();
  if (q === null) { closeSlashMenu(); return; }
  // Re-read when the menu opens: a project switch or a new folder may have
  // changed what is there.
  const skills = await loadSkills($('slash-menu').hidden);
  if (slashQuery() !== q) return;   // the text moved on while the list loaded
  const match = (id, name) => !q || id.includes(q) || String(name || '').toLowerCase().includes(q);
  const items = [];
  if (activeSkills.length && match('skill off')) items.push({ kind: 'skill', label: '/skill off', detail: `Turn off ${activeSkills.map(id => '/' + id).join(', ')}.`, fill: '/skill off', send: true });
  // Plugin skills can run to hundreds, so they join the list once you type.
  let pluginCount = 0;
  let shown = 0;
  for (const s of skills) {
    if (s.source === 'plugin' && !q) { pluginCount++; continue; }
    if (!match(s.id, s.name)) continue;
    if (++shown > SLASH_LIMIT) continue;
    items.push({ kind: 'skill', label: '/' + s.id, detail: s.description || s.name, source: s.source === 'plugin' ? `Plugin: ${s.plugin}` : (SKILL_SOURCE[s.source] || s.source), on: activeSkills.includes(s.id), fill: `/${s.id} ` });
  }
  slashNote = pluginCount ? `${pluginCount} more from your Claude Code plugins: type to search them.`
    : shown > SLASH_LIMIT ? `${shown - SLASH_LIMIT} more match: keep typing to narrow the list.` : '';
  for (const c of SLASH_COMMANDS) if (match(c.cmd)) items.push({ kind: 'command', ...c });
  slashItems = items;
  slashIndex = 0;
  renderSlashMenu();
}

function renderSlashMenu() {
  const menu = $('slash-menu'); const list = $('slash-list');
  list.replaceChildren();
  if (!slashItems.length) {
    const empty = document.createElement('div'); empty.className = 'slash-empty';
    empty.textContent = 'No command or skill starts with that.';
    list.append(empty);
  }
  let lastKind = '';
  slashItems.forEach((item, i) => {
    if (item.kind !== lastKind) {
      const head = document.createElement('div'); head.className = 'slash-group'; head.setAttribute('role', 'presentation');
      head.textContent = item.kind === 'skill' ? 'Skills' : 'Commands';
      list.append(head); lastKind = item.kind;
    }
    const row = document.createElement('div'); row.className = 'slash-item'; row.id = `slash-opt-${i}`;
    row.setAttribute('role', 'option'); row.setAttribute('aria-selected', String(i === slashIndex));
    const top = document.createElement('div'); top.className = 'slash-top';
    const name = document.createElement('strong'); name.textContent = item.label;
    top.append(name);
    if (item.on) { const on = document.createElement('span'); on.className = 'slash-on'; on.textContent = 'On'; top.append(on); }
    if (item.source) { const src = document.createElement('span'); src.className = 'slash-src'; src.textContent = item.source; top.append(src); }
    const detail = document.createElement('span'); detail.className = 'slash-detail'; detail.textContent = item.detail;
    row.append(top, detail);
    row.addEventListener('mousedown', (e) => { e.preventDefault(); pickSlash(i); });
    list.append(row);
  });
  if (slashNote) { const note = document.createElement('div'); note.className = 'slash-empty'; note.setAttribute('role', 'presentation'); note.textContent = slashNote; list.append(note); }
  menu.hidden = false;
  input.setAttribute('aria-expanded', 'true');
  syncSlashActive();
}

function syncSlashActive() {
  const list = $('slash-list');
  list.querySelectorAll('.slash-item').forEach((row, i) => row.setAttribute('aria-selected', String(i === slashIndex)));
  const active = $(`slash-opt-${slashIndex}`);
  if (active) { input.setAttribute('aria-activedescendant', active.id); active.scrollIntoView({ block: 'nearest' }); }
  else input.removeAttribute('aria-activedescendant');
}

function closeSlashMenu() {
  const menu = $('slash-menu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
}

function pickSlash(i) {
  const item = slashItems[i];
  if (!item) return;
  input.value = item.fill;
  closeSlashMenu();
  autosize();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  if (item.send) void submit();
}

// Keys while the menu is open. Returns true when the key was used.
function slashKeydown(e) {
  const menu = $('slash-menu');
  if (!menu || menu.hidden || e.isComposing) return false;
  if (e.key === 'Escape') { e.preventDefault(); closeSlashMenu(); return true; }
  if (!slashItems.length) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    slashIndex = (slashIndex + (e.key === 'ArrowDown' ? 1 : -1) + slashItems.length) % slashItems.length;
    syncSlashActive();
    return true;
  }
  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
    // Enter on a name already typed in full sends it; otherwise it picks.
    const typed = input.value.trim().toLowerCase();
    if (e.key === 'Enter' && slashItems.some(item => item.label === typed && (item.kind === 'skill' || item.send))) { closeSlashMenu(); return false; }
    e.preventDefault();
    pickSlash(slashIndex);
    return true;
  }
  return false;
}

async function handleSkillCommand(text) {
  const off = /^\/skills?(?:\s+(off|none))?\s*$/i.exec(text);
  if (off) {
    if (!off[1]) { input.value = '/'; autosize(); input.focus(); await updateSlashMenu(); return true; }
    input.value = ''; autosize();
    await setSkillsOn([], 'skills off: the next answer follows no skill');
    return true;
  }
  const m = /^\/([a-z0-9][\w.-]*)(?:\s+([\s\S]*))?$/i.exec(text);
  if (!m) return false;
  const id = m[1].toLowerCase();
  if (['research', 'antislop', 'good', 'bad', 'goal'].includes(id)) return false;
  const skills = await loadSkills(true);
  const skill = skills.find(s => s.id === id);
  if (!skill) return false;   // not a skill: an ordinary message that starts with /
  input.value = ''; autosize();
  if (!activeSkills.includes(id)) {
    const ok = await setSkillsOn([...activeSkills, id], `skill on: ${skill.name}. Muse follows it for the rest of this session; /skill off stops it.`);
    if (!ok) return true;
  } else if (!m[2]) {
    addSysNote(`${skill.name} is already on for this session.`, false, 'mem');
  }
  const task = (m[2] || '').trim();
  if (task) await submit(task);
  return true;
}

async function setSkillsOn(ids, note) {
  if (busy || loadingSession) { addSysNote('Finish the current task before changing skills.', true); return false; }
  try {
    const res = await window.muse.applySkills(ids);
    if (!res || !res.ok) { addSysNote(`could not change skills: ${String(res && res.error || 'unknown error')}`, true); return false; }
    activeSkills = res.active || [];
    addSysNote(note, false, 'mem');
    return true;
  } catch (e) { reportError(e); return false; }
}

$('slash-open-folder')?.addEventListener('click', async () => {
  closeSlashMenu();
  const res = await window.muse.openSkillsFolder();
  if (!res || !res.ok) { addSysNote(`could not open the skills folder: ${String(res && res.error || 'unknown error')}`, true); return; }
  skillCache = null;
  addSysNote(`Put each skill in its own folder with a SKILL.md inside, in ${res.dir}. Type / to see it.`, false, 'mem');
});

/* ---------- research orchestrator (/research <topic>) ---------- */
const RESEARCH_STAGE_TEXT = {
  start: (d) => `research brief started - ${d.papers || 6} papers, output in ${d.outDir || 'the briefs folder'}`,
  plan: (d) => `planned: ${(d.queries || []).length} searches, ${(d.outline || []).length} sections`,
  'search-progress': (d) => `searched "${d.query}" - ${d.found} candidates so far`,
  'search-warning': (d) => `search for "${d.query}" could not run: ${d.error}`,
  search: (d) => `selected ${d.count} papers`,
  'read-progress': (d) => `read ${d.read}/${d.total} papers`,
  read: (d) => `took notes on ${d.count} papers`,
  draft: (d) => `draft written (${d.chars} characters)`,
  critique: (d) => (d.ok ? `review score ${d.score}/10` : 'the reviewer could not score the draft'),
  revise: (d) => `revised after the review (${d.chars} characters)`,
  converged: (d) => `stopped revising (${d.score}/10${d.reason ? ' - ' + d.reason : ''})`,
  done: (d) => `brief ready (${d.score}/10)`,
  error: (d) => `research stopped: ${d.message}`,
};

function addBriefChip(result) {
  const el = document.createElement('div');
  el.className = 'sysnote action-chip';
  const label = document.createElement('span');
  label.className = 'q-label';
  const score = result.score != null ? ` · review ${result.score}/10` : '';
  label.textContent = `research brief ready${score} · ${result.papers || 0} sources`;
  const btn = document.createElement('button');
  btn.className = 'q-btn';
  btn.textContent = 'open folder';
  btn.addEventListener('click', async () => {
    try { await window.muse.revealPath ? window.muse.revealPath(result.briefPath) : null; } catch { /* optional */ }
  });
  el.append(label, btn);
  transcript.append(el);
  reveal(el, 8);
  scrollDown();
}

async function runResearchBrief(topic) {
  if (busy || loadingSession || currentApproval) { addSysNote('Finish the current task before starting a research brief.', true); return; }
  addMsg('user', `research brief: ${topic}`);
  setBusy(true);
  showThinking(true);
  $('crumb').textContent = 'Researching…';
  const stageLines = [];
  const off = window.muse.onResearchStage ? window.muse.onResearchStage(({ stage, data }) => {
    const fn = RESEARCH_STAGE_TEXT[stage];
    if (!fn) return;
    const line = fn(data || {});
    stageLines.push(line);
    addSysNote(line, false, 'mem');
  }) : null;
  try {
    const res = await window.muse.researchBrief({ topic });
    if (!res || !res.ok) {
      addSysNote(`research brief failed: ${String(res && res.error || 'unknown error')}`, true);
      return;
    }
    addMsg('assistant', res.brief || 'The brief was written to disk.');
    addBriefChip(res);
  } catch (e) {
    reportError(e);
  } finally {
    try { off && off(); } catch { /* listener already gone */ }
    setBusy(false);
    showThinking(false);
    $('crumb').textContent = activeSessionId ? crumbTitle : t('crumb.new', 'New session');
    refreshStatus();
  }
}

/* ---------- boot splash: particle reconstruction (click to skip) ---------- */
(function bootSplash() {
  const splash = document.getElementById && document.getElementById('splash');
  if (!splash || !splash.querySelector) return;
  const frameEl = splash.querySelector('.s-frame');
  const canvas = splash.querySelector('.s-fx');
  const logoEl = splash.querySelector('.s-logo');
  if (!frameEl || !canvas || !logoEl || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d', { alpha: true });
  const RM = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

  const T = { convStart: 260, glitchStart: 1100, glitchEnd: 1800, seat: 1850, swap: 2050, end: 2800 };

  let W = 0, H = 0, particles = [], startTime = 0, raf = 0, running = false, done = false;

  function cssVar(name, fallback) {
    try {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    } catch { return fallback; }
  }

  function dismiss() {
    if (done) return;
    done = true;
    cancelAnimationFrame(raf);
    splash.classList.add('gone');
    setTimeout(() => { try { splash.remove(); } catch {} }, 500);
  }

  function sampleParticles() {
    const S = 220;
    const off = document.createElement('canvas');
    off.width = S; off.height = S;
    const octx = off.getContext('2d');
    const svg = logoEl.querySelector('svg');
    const xml = new XMLSerializer().serializeToString(svg)
      .replace('<svg ', '<svg width="220" height="220" xmlns="http://www.w3.org/2000/svg" ');
    const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          octx.clearRect(0, 0, S, S);
          octx.drawImage(img, 0, 0, S, S);
          const data = octx.getImageData(0, 0, S, S).data;
          const inkC = cssVar('--hero-ink', '#26251f');
          const limeC = cssVar('--hero-lime', '#80e044');
          const inkRGB = hexToRgb(inkC), limeRGB = hexToRgb(limeC);
          const pts = [];
          for (let y = 0; y < S; y += 2) {
            for (let x = 0; x < S; x += 2) {
              const i = (y * S + x) * 4;
              const a = data[i + 3];
              if (a < 40) continue;
              const r = data[i], g = data[i + 1], b = data[i + 2];
              const isLime = g > 150 && g > r * 1.6 && g > b * 1.6;
              const isWhite = r > 200 && g > 200 && b > 200;
              if (isWhite) continue;                 // disc = negative space
              pts.push({ x, y, col: isLime ? limeRGB : inkRGB, size: isLime ? 2.1 : 1.7 });
            }
          }
          resolve(pts);
        } finally { URL.revokeObjectURL(url); }
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve([]); };
      img.src = url;
    });
  }

  function hexToRgb(h) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(h).trim().replace(/ /g, ''));
    const hex = m ? m[1] : '26251f';
    return [parseInt(hex.slice(0,2),16), parseInt(hex.slice(2,4),16), parseInt(hex.slice(4,6),16)];
  }

  function buildParticles(pts) {
    const scale = W / 220;
    particles = pts.map((p) => {
      const tx = p.x * scale, ty = p.y * scale;
      const ang = Math.random() * Math.PI * 2;
      const dist = (0.5 + Math.random() * 1.1) * (W * 0.32);
      return {
        tx, ty,
        sx: tx + Math.cos(ang) * dist,
        sy: ty + Math.sin(ang) * dist,
        size: p.size * scale * 0.9,
        col: p.col,
        delay: (p.x / 220) * 520 + Math.random() * 140,
        jx: (Math.random() - 0.5) * 24, jy: (Math.random() - 0.5) * 24,
        ph: Math.random() * Math.PI * 2,
        flick: 0.4 + Math.random() * 0.6,
      };
    });
  }

  let glitchSeed = 0;
  function glitchOffset(px, py, t) {
    for (let b = 0; b < 3; b++) {
      const seed = Math.sin((b + 1) * 12.9898 + glitchSeed) * 43758.5453;
      const f = seed - Math.floor(seed);
      const bandY = (0.2 + f * 0.6) * H;
      const bandH = H * 0.03;
      if (py > bandY && py < bandY + bandH) {
        const amp = 14 * Math.sin(t * 0.02 + b * 3);
        return amp * (1 - Math.abs((py - bandY) / bandH - 0.5) * 2);
      }
    }
    return 0;
  }

  function easeOutCubic(x){ return 1 - Math.pow(1 - x, 3); }

  function render(now) {
    if (!running) return;
    const t = now - startTime;
    glitchSeed = Math.floor(t / 90);
    ctx.clearRect(0, 0, W, H);
    const glitchW = t > T.glitchStart && t < T.glitchEnd
      ? Math.sin(((t - T.glitchStart) / (T.glitchEnd - T.glitchStart)) * Math.PI) : 0;
    const swapW = Math.min(Math.max((t - T.swap) / (T.end - T.swap), 0), 1);
    const rgb = (c) => 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')';
    for (const p of particles) {
      const localT = Math.min(Math.max((t - T.convStart - p.delay) / 620, 0), 1);
      if (localT <= 0) {
        const flick = 0.25 + 0.5 * Math.abs(Math.sin(t * 0.012 * p.flick + p.ph));
        ctx.globalAlpha = flick * 0.55;
        ctx.fillStyle = rgb(p.col);
        ctx.fillRect(p.sx + Math.sin(t*0.002+p.ph)*6, p.sy + Math.cos(t*0.0023+p.ph)*6, p.size, p.size);
        continue;
      }
      const e = easeOutCubic(localT);
      let x = p.sx + (p.tx - p.sx) * e;
      let y = p.sy + (p.ty - p.sy) * e;
      const jdecay = (1 - localT) * (1 - glitchW * 0.6);
      x += Math.sin(t*0.02+p.ph) * p.jx * jdecay;
      y += Math.cos(t*0.023+p.ph) * p.jy * jdecay;
      if (glitchW > 0) { x += glitchOffset(x, y, t) * glitchW; y += (Math.random()-0.5)*2.5*glitchW; }
      let a = 0.5 + 0.5 * easeOutCubic(localT);
      if (localT < 1 && Math.random() < 0.12 * (1 - localT)) a *= 0.3;
      if (glitchW > 0 && Math.random() < 0.08) a *= 0.55;
      a *= (1 - swapW);
      if (a <= 0.01) continue;
      ctx.globalAlpha = Math.min(a, 1);
      ctx.fillStyle = rgb(p.col);
      ctx.fillRect(x, y, p.size, p.size);
    }
    ctx.globalAlpha = 1;
    if (t >= T.swap - 160) logoEl.classList.add('show');
    if (t >= T.end) { dismiss(); return; }
    raf = requestAnimationFrame(render);
  }

  async function play() {
    if (RM) { splash.classList.add('skip'); setTimeout(dismiss, 700); return; }
    const rect = frameEl.getBoundingClientRect();
    const DPR = Math.min((typeof devicePixelRatio === 'number' ? devicePixelRatio : 1), 2);
    canvas.width = Math.round(rect.width * DPR);
    canvas.height = Math.round(rect.height * DPR);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(DPR, DPR);
    W = rect.width; H = rect.height;
    let pts = [];
    try { pts = await sampleParticles(); } catch (e) { pts = []; }
    if (!pts.length) { splash.classList.add('skip'); setTimeout(dismiss, 350); return; }
    buildParticles(pts);
    running = true;
    startTime = performance.now();
    raf = requestAnimationFrame(render);
  }

  splash.addEventListener('click', dismiss, { once: false });
  if (document.readyState === 'complete' || document.readyState === 'interactive') play();
  else document.addEventListener('DOMContentLoaded', () => play(), { once: true });
})();

/* ---------- hero smoke glow ---------------------------------------------
   The DotOrbit background is mounted separately by lib/dot-orbit.js.
   This WebGL1 layer supplies the existing transparent hero emblem glow. */
(function shaders() {
  const VERT = 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}';

  // SmokeRing, ported from paper-design/shaders smoke-ring.ts (Apache 2.0).
  // Radial gradient shaped with layered value-noise into a smoky ring. White
  // on transparent, premultiplied so it glows over the emblem with no square
  // edge. Params follow the user spec: noiseScale 3, 8 iterations, radius .25,
  // thickness .65, innerShape .7, speed .5, scale .8.
  const FRAG_HEAT = [
    'precision highp float;',
    'uniform vec2 u_res;uniform float u_time;',
    'uniform vec3 u_cFront;',
    'uniform float u_thickness,u_radius,u_inner,u_scale,u_speed;',
    'uniform float u_noiseScale,u_noiseIter;',
    'float randomR(vec2 p){p=fract(p*vec2(443.897,441.423));',
    ' p+=dot(p,p.yx+19.19);return fract((p.x+p.y)*p.x);}',
    'float valueNoise(vec2 st){',
    ' vec2 i=floor(st),f=fract(st);',
    ' float a=randomR(i),b=randomR(i+vec2(1.,0.)),c=randomR(i+vec2(0.,1.)),d=randomR(i+vec2(1.,1.));',
    ' vec2 u=f*f*(3.-2.*f);',
    ' return mix(mix(a,b,u.x),mix(c,d,u.x),u.y);}',
    'vec2 fbm(vec2 n0,vec2 n1){',
    ' vec2 total=vec2(0.);float amp=.4;',
    ' for(int i=0;i<8;i++){',
    '  if(i>=int(u_noiseIter))break;',
    '  total.x+=valueNoise(n0)*amp;',
    '  total.y+=valueNoise(n1)*amp;',
    '  n0*=1.99;n1*=1.99;amp*=.65;',
    ' }',
    ' return total;}',
    'float getNoise(vec2 uv,vec2 pUv,float t){',
    ' vec2 pl=pUv+.03*t;',
    ' float period=max(abs(u_noiseScale*6.2831853),1e-6);',
    ' vec2 pr=vec2(fract(pUv.x/period)*period,pUv.y)+.03*t;',
    ' vec2 noise=fbm(pl,pr);',
    ' return mix(noise.y,noise.x,smoothstep(-.25,.25,uv.x));}',
    'void main(){',
    ' vec2 uv=(gl_FragCoord.xy-.5*u_res)/u_res.y;',
    ' vec2 s_uv=uv/u_scale;',
    ' float t=u_time*u_speed;',
    ' float cyc=3.;float per=2.*cyc;',
    ' float lt1=fract((.1*t+cyc)/per)*per;',
    ' float lt2=fract((.1*t)/per)*per;',
    ' float tbl=.5+.5*sin(.1*t*3.14159/cyc-.5*3.14159);',
    ' float atg=atan(s_uv.y,s_uv.x)+.001;',
    ' float l=length(s_uv);',
    ' float rad=.5*l-inversesqrt(max(1e-4,l));',
    ' vec2 p1=vec2(atg,lt1-rad)*u_noiseScale;',
    ' vec2 p2=vec2(atg,lt2-rad)*u_noiseScale;',
    ' float n=mix(getNoise(s_uv,p1,t),getNoise(s_uv,p2,t),tbl);',
    ' s_uv*=.8+1.2*n;',
    ' float d=length(s_uv);',
    ' float ring=1.-smoothstep(u_radius,u_radius+u_thickness,d);',
    ' ring*=smoothstep(u_radius-u_inner*u_inner*u_inner*u_thickness,u_radius,d);',
    ' vec3 col=u_cFront;',
    ' gl_FragColor=vec4(col*ring,ring);}',               // premultiplied
  ].join('\n');

  function hexToUnit(h, fb) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(h || '').trim());
    if (!m) return fb;
    const n = parseInt(m[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  function cssVar(name, fb) {
    try {
      const v = getComputedStyle(document.body).getPropertyValue(name).trim();
      return v || fb;
    } catch { return fb; }
  }
  function numVar(name, fb) {
    const v = parseFloat(cssVar(name, String(fb)));
    return Number.isFinite(v) ? v : fb;
  }

  // alpha=true for the heat layer: it must composite over the emblem, not cover
  // it with an opaque square. The background stays opaque (alpha:false) so it
  // never shows the window paint through.
  function makeGl(canvas, frag, transparent) {
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    let gl = null;
    try {
      gl = canvas.getContext('webgl', {
        alpha: !!transparent, antialias: false, depth: false, stencil: false,
        premultipliedAlpha: true,
      });
    } catch {}
    if (!gl) return null;
    if (transparent) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);   // premultiplied
      gl.clearColor(0, 0, 0, 0);
    }
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { gl.deleteShader(s); return null; }
      return s;
    };
    const vs = sh(gl.VERTEX_SHADER, VERT), fs = sh(gl.FRAGMENT_SHADER, frag);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    return { gl, u: (n) => gl.getUniformLocation(prog, n) };
  }

  const RM = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const heat = { list: [] };        // hero canvases, rebuilt with each empty state

  let lastTime = 0;
  window.__museHeatAttach = (canvas) => {
    const ctx = makeGl(canvas, FRAG_HEAT, true);
    if (!ctx) return;
    heat.list = heat.list.filter((e) => e.canvas.isConnected);
    heat.list.push({ canvas, ctx });
    // first layout may not have run yet: fit now if measurable, else next frame
    const fit = () => { sizeCanvas(canvas, ctx, 1.5); drawHeat(lastTime); };
    if (canvas.clientWidth > 0) fit();
    else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fit);
    else fit();
  };

  function sizeCanvas(canvas, ctx, dprCap) {
    const dpr = Math.min(window.devicePixelRatio || 1, dprCap);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w; canvas.height = h;
      ctx.gl.viewport(0, 0, w, h);
    }
    return [w, h];
  }

  function drawHeat(time) {
    for (const entry of heat.list) {
      if (!entry.canvas.isConnected) continue;
      const [w, h] = sizeCanvas(entry.canvas, entry.ctx, 1.5);
      const gl = entry.ctx.gl, u = entry.ctx.u;
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(u('u_res'), w, h);
      gl.uniform1f(u('u_time'), time);
      gl.uniform3fv(u('u_cFront'), hexToUnit(cssVar('--smoke-front', '#ffffff'), [1, 1, 1]));
      gl.uniform1f(u('u_thickness'), numVar('--smoke-thickness', .65));
      gl.uniform1f(u('u_radius'), numVar('--smoke-radius', .25));
      gl.uniform1f(u('u_inner'), numVar('--smoke-innerShape', .7));
      gl.uniform1f(u('u_scale'), numVar('--smoke-scale', .8));
      gl.uniform1f(u('u_speed'), numVar('--smoke-speed', .5));
      gl.uniform1f(u('u_noiseScale'), numVar('--smoke-noiseScale', 3));
      gl.uniform1f(u('u_noiseIter'), numVar('--smoke-noiseIterations', 8));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    heat.list = heat.list.filter((e) => e.canvas.isConnected);
  }

  let raf = 0, running = false, t0 = 0;
  function frame(now) {
    if (!running) return;
    const time = (now - t0) / 1000;
    lastTime = time;

    drawHeat(time);
    raf = requestAnimationFrame(frame);
  }
  function start() {
    if (running || RM || document.body.classList.contains('shader-off')) return;
    if (typeof requestAnimationFrame !== 'function') return;   // test DOMs: static only
    running = true; t0 = performance.now();
    raf = requestAnimationFrame(frame);
  }
  function stop() { running = false; cancelAnimationFrame(raf); }
  function renderOnce() { drawHeat(0); }

  // theme or var changes repaint a static frame so colors follow immediately
  window.__museShaderRefresh = () => {
    if (typeof window.dispatchEvent === 'function') window.dispatchEvent(new Event('muse-shader-refresh'));
    heat.list = heat.list.filter((e) => e.canvas.isConnected);
    if (RM || !running) renderOnce();
  };

  const toggle = document.getElementById('pref-shader');
  // The moving glow starts off: it is decoration, and still is the calmer default.
  if (toggle && !toggle.checked) document.body.classList.add('shader-off');
  if (toggle) {
    toggle.addEventListener('change', () => {
      document.body.classList.toggle('shader-off', !toggle.checked);
      if (toggle.checked) { renderOnce(); start(); } else stop();
    });
  }
  // glass opacity slider: writes --glass-opacity on body, which both theme
  // --glass-fill formulas consume. Inline var beats the theme default.
  const glassSlider = document.getElementById('glass-opacity');
  const glassLabel = document.getElementById('glass-opacity-val');
  if (glassSlider && glassLabel) {
    glassSlider.addEventListener('input', () => {
      const v = parseInt(glassSlider.value, 10) / 100;
      // write on :root — --glass-fill consumes the var where it's declared,
      // so a body-level inline value never reaches the panes.
      if (document.documentElement && document.documentElement.style) {
        document.documentElement.style.setProperty('--glass-opacity', String(v));
      }
      glassLabel.textContent = glassSlider.value + '%';
    });
  }
  if (document.addEventListener) {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stop();
      else if (toggle && toggle.checked) start();
    });
  }
  if (window.addEventListener) window.addEventListener('resize', () => { if (RM || !running) renderOnce(); });


  renderOnce();
  start();
})();

/* ---------- boot ---------- */
if (window.MuseI18n) window.MuseI18n.applyDom();
renderEmpty();
// Swap the sidebar brand glyph for the spark mark (theme-aware via CSS).
try {
  const brandMark = document.querySelector('.brand-mark');
  if (brandMark) {
    brandMark.replaceChildren();
    brandMark.append(mkSparkSvg(20));
    attachSparkReplay(brandMark, true);
  }
} catch {}
setWorkbenchCollapsed(typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 1100px)').matches);
// Simple view is the default: chat, folder and model. Boards, pages, desktops,
// the learning and design studios and the status strip wait behind "Show
// advanced tools", which is remembered in the profile like the side panels.
let advancedView = false;
function setAdvancedView(on, remember = false) {
  advancedView = !!on;
  document.body.classList.toggle('simple-view', !advancedView);
  const b = $('btn-advanced');
  if (b) { b.setAttribute('aria-pressed', String(advancedView)); b.title = advancedView ? 'Hide boards, pages, desktops and other advanced tools' : 'Show boards, pages, desktops, learning and design tools'; }
  const l = $('advanced-label'); if (l) l.textContent = advancedView ? 'Hide advanced tools' : 'Show advanced tools';
  if (remember) { try { window.muse?.setLayout?.({ advanced: advancedView }); } catch {} }
}
setAdvancedView(false);
$('btn-advanced')?.addEventListener('click', () => setAdvancedView(!advancedView, true));
void (async () => {
  try {
    const layout = await window.muse?.getLayout?.();
    if (!layout) return;
    setAdvancedView(layout.advanced === true);
    if (layout.leftHidden) setHistoryHidden(true);
    const small = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 1100px)').matches;
    if (typeof layout.rightHidden === 'boolean' && !small) setWorkbenchCollapsed(layout.rightHidden);
    else if (!layout.advanced && !small) setWorkbenchCollapsed(true);
  } catch {}
})();
if (typeof window.matchMedia === 'function') {
  const panelMedia = window.matchMedia('(max-width: 1100px)');
  panelMedia.addEventListener?.('change', event => setWorkbenchCollapsed(event.matches));
}

refreshStatus();
refreshSessions();
refreshProject();
refreshVoiceStatus();
input.focus();

/* ---------- pointer highlight on starter cards ------------------------------- */
document.body.addEventListener('pointermove', (e) => {
  const card = e.target && e.target.closest && e.target.closest('.starter');
  if (!card) return;
  const r = card.getBoundingClientRect();
  card.style.setProperty('--mx', `${((e.clientX - r.left) / Math.max(1, r.width)) * 100}%`);
  card.style.setProperty('--my', `${((e.clientY - r.top) / Math.max(1, r.height)) * 100}%`);
}, { passive: true });

/* ---------- MCP servers panel (settings) ---------- */
async function renderMcpList() {
  const wrap = $('mcp-list');
  if (!wrap) return;
  wrap.textContent = 'loading…';
  let servers = [];
  try { servers = await window.muse.mcpList(); }
  catch (e) { wrap.textContent = `Cannot load MCP servers: ${e.message || e}`; return; }
  wrap.innerHTML = '';
  if (!servers.length) { wrap.textContent = 'No MCP servers configured yet.'; return; }
  for (const s of servers) {
    const row = document.createElement('div');
    row.className = 'pref';
    row.style.cssText = 'align-items:center;gap:8px;justify-content:space-between;flex-wrap:wrap';
    const left = document.createElement('span');
    left.style.cssText = 'font-weight:600;font-size:13px';
    left.textContent = `${s.name}${s.enabled ? '' : ' (disabled)'}: ${s.command} ${s.args.join(' ')}`.trim();
    const st = document.createElement('span');
    st.style.cssText = 'color:var(--color-muted-fg);font-size:12px';
    st.textContent = s.enabled ? (s.running ? `connected · ${s.tools} tools` : 'not connected (starts next turn/restart)') : 'off';
    const btns = document.createElement('div');
    btns.style.cssText = 'display:flex;gap:6px';
    const edit = document.createElement('button');
    edit.className = 'btn-ghost'; edit.textContent = 'edit';
    edit.addEventListener('click', () => {
      $('f-mcp-name').value = s.name; $('f-mcp-command').value = s.command;
      $('f-mcp-args').value = s.args.join(' '); $('f-mcp-env').value = s.env.join(', ');
    });
    const tog = document.createElement('button');
    tog.className = 'btn-ghost'; tog.textContent = s.enabled ? 'disable' : 'enable';
    tog.addEventListener('click', async () => {
      tog.disabled = true;
      const r = await window.muse.mcpSave({ name: s.name, server: { command: s.command, args: s.args, env: s.env, timeout_s: s.timeout_s }, enabled: !s.enabled });
      tog.disabled = false;
      if (!r.ok) { $('settings-err').textContent = r.error; return; }
      renderMcpList();
    });
    const del = document.createElement('button');
    del.className = 'btn-ghost'; del.textContent = 'remove';
    del.addEventListener('click', async () => {
      if (!confirm(`Remove MCP server "${s.name}"?`)) return;
      del.disabled = true;
      const r = await window.muse.mcpRemove(s.name);
      del.disabled = false;
      if (!r.ok) { $('settings-err').textContent = r.error; return; }
      addSysNote(`mcp: ${s.name} removed`);
      renderMcpList();
    });
    btns.append(edit, tog, del);
    const grp = document.createElement('div');
    grp.style.cssText = 'display:flex;flex-direction:column;gap:2px;min-width:0';
    grp.append(left, st);
    row.append(grp, btns);
    wrap.append(row);
  }
}

$('btn-mcp-refresh').addEventListener('click', renderMcpList);

/* Claude-Desktop-style sidebar nav: every row drives a real view. */
$('btn-nav-search')?.addEventListener('click', () => $('btn-command')?.click());
$('btn-nav-projects')?.addEventListener('click', () => { closeMobileHistory(); document.querySelector('[data-nav="projects"]')?.click(); });
$('btn-nav-boards')?.addEventListener('click', () => { closeMobileHistory(); document.querySelector('[data-nav="dashboards"]')?.click(); });
$('btn-nav-artifacts')?.addEventListener('click', () => { closeMobileHistory(); try { openPagesView(); } catch { /* view not ready */ } });
$('btn-nav-customize')?.addEventListener('click', () => { openSettings('workspace'); });
$('composer-project')?.addEventListener('click', () => $('btn-project')?.click());

/* MCP quick add: presets fill the form so nobody hand-types npx lines. */
// Pinned versions: an unpinned `npx pkg` pulls whatever is newest at every
// start — a compromised npm release becomes code execution on next launch.
// (The SQLite preset is gone: the package left the registry, and Muse's own
// registered data sources cover it without a third-party server.)
const MCP_PRESETS = [
  ['Filesystem', 'docs', 'npx', '-y @modelcontextprotocol/server-filesystem@2.4.1 D:/projects', ''],
  ['GitHub', 'github', 'npx', '-y @modelcontextprotocol/server-github@2025.4.8', 'GITHUB_TOKEN=your token'],
  ['PostgreSQL', 'postgres', 'npx', '-y @modelcontextprotocol/server-postgres@0.6.2 postgresql://localhost/db', ''],
  ['Browser', 'browser', 'npx', '-y @modelcontextprotocol/server-puppeteer@2025.5.12', ''],
  ['Memory', 'memory', 'npx', '-y @modelcontextprotocol/server-memory@2.2.2', ''],
];
const presetWrap = $('mcp-presets');
if (presetWrap) {
  for (const [label, name, command, args, env] of MCP_PRESETS) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'mcp-preset'; b.textContent = label;
    b.title = `${command} ${args}`;
    b.addEventListener('click', () => {
      $('f-mcp-name').value = name; $('f-mcp-command').value = command;
      $('f-mcp-args').value = args; $('f-mcp-env').value = env;
      $('f-mcp-name').focus();
    });
    presetWrap.append(b);
  }
}
$('btn-mcp-import')?.addEventListener('click', async () => {
  const err = $('settings-err'); if (err) err.textContent = '';
  const btn = $('btn-mcp-import'); if (btn) btn.disabled = true;
  try {
    const r = await window.muse.mcpImportClaude();
    if (!r || !r.ok) { if (err) err.textContent = (r && r.error) || 'Import failed'; return; }
    if (!r.entries.length) { addSysNote('mcp: no servers in the Claude Desktop config'); return; }
    if (!confirm(`Add ${r.entries.length} MCP server(s) from Claude Desktop: ${r.entries.map((x) => x.name).join(', ')}?`)) return;
    let added = 0;
    for (const s of r.entries) {
      const res = await window.muse.mcpSave({ name: s.name, server: { command: s.command, args: s.args, env: s.env }, enabled: true });
      if (res.ok) added += 1; else if (err) err.textContent = res.error;
    }
    addSysNote(`mcp: imported ${added} server(s) from Claude Desktop`);
    renderMcpList();
  } catch (e) { if (err) err.textContent = `Import failed: ${e.message || e}`; }
  finally { if (btn) btn.disabled = false; }
});

$('btn-mcp-save').addEventListener('click', async () => {
  const err = $('settings-err');
  err.textContent = '';
  const btn = $('btn-mcp-save');
  btn.disabled = true;
  try {
    // simple space-split respecting double quotes (npx "-y" style args survive)
    const args = ($('f-mcp-args').value.trim().match(/"[^"]*"|\S+/g) || []).map(a => a.replace(/^"|"$/g, ''));
    const env = $('f-mcp-env').value.split(',').map(x => x.trim()).filter(Boolean);
    const r = await window.muse.mcpSave({
      name: $('f-mcp-name').value.trim(),
      server: { command: $('f-mcp-command').value.trim(), args, env },
      enabled: true,
    });
    if (!r.ok) { err.textContent = r.error; return; }
    addSysNote(`mcp: ${$('f-mcp-name').value.trim()} saved: reconnecting`);
    renderMcpList();
  } catch (e) { err.textContent = `Save failed: ${e.message || e}`; }
  finally { btn.disabled = false; }
});
