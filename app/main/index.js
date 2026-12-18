'use strict';
// Boot diagnostics: any uncaught error in main is captured to a log file
// before the (silent) process exit, so packaged runs are debuggable.
function appendBootLog(msg) {
  try {
    const fs = require('fs'), path = require('path'), os = require('os');
    fs.appendFileSync(path.join(os.tmpdir(), 'muse-main-crash.log'),
      `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

process.on('uncaughtException', (e) => {
  try {
    const fs = require('fs'), path = require('path'), os = require('os');
    fs.appendFileSync(path.join(os.tmpdir(), 'muse-main-crash.log'),
      `[${new Date().toISOString()}] uncaught: ${e && e.stack || e}\n`);
  } catch {}
  try { console.error(e); } catch {}
});
process.on('unhandledRejection', (e) => {
  try {
    const fs = require('fs'), path = require('path'), os = require('os');
    fs.appendFileSync(path.join(os.tmpdir(), 'muse-main-crash.log'),
      `[${new Date().toISOString()}] unhandledRejection: ${e && e.stack || e}\n`);
  } catch {}
});

// app/main/index.js - Electron main. Thin shell, nanoMuse-style:
// window + native menus minimal, agent runs in-process (renderer drives it over preload).

const { app, BrowserWindow, WebContentsView, Menu, dialog, shell, safeStorage, Tray, nativeImage, Notification, powerMonitor, protocol, net, session, clipboard, ipcMain } = require('electron');

// One Muse per profile. Closing the window only hides it to the tray, so a
// second launch from the Start menu or desktop would otherwise start a fresh
// copy next to the hidden one: two agents on one memory store, which then
// turns memory off to stay consistent. A second launch instead hands over to
// the running copy, which brings its window back, and exits.
// The lock file lives in the profile folder, which a first launch has not made yet.
try { require('fs').mkdirSync(app.getPath('userData'), { recursive: true }); } catch {}
if (!app.requestSingleInstanceLock()) {
  // process.exit stops right here, before anything below opens the memory store.
  app.exit(0);
  process.exit(0);
}
app.on('second-instance', () => {
  if (!app.isReady()) return;
  if (!mainWindow || mainWindow.isDestroyed()) { createWindow(); return; }
  showMainWindow();
});
const path = require('path');
const { pathToFileURL } = require('node:url');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

protocol.registerSchemesAsPrivileged([
  { scheme: 'muse-preview', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  { scheme: 'muse-site', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

const { loadConfig, configDir, userConfigFile } = require('../harness/config');
const { Agent } = require('../harness/agent');
const sessionStore = require('../harness/session');   // used by sessions:* IPC below
const approvalRecord = require('../harness/approval-record');
const runLog = require('../harness/run-log');   // run ledger rows (runs:* IPC)

let mainWindow = null;
let agent = null;
let memoryError = null;
const ALWAYS_ON_MEMORY_FLAGS = Object.freeze({ adaptive_ranking: true, adaptive_budget: true, query_clustering: true });
let agentBusy = false;
// Turn queue (queue_after_active semantics): messages sent while a run is
// active wait here and drain in order after it settles. 'steer' promotes an
// item and cancels the active run so the promoted message runs next.
const turnQueue = [];                 // {commandId, text, project}
// Idempotent dispatch: commandId -> recorded result. A retried/resent command
// is acknowledged from the receipt instead of executing twice.
const completedCommands = new Map();
function queueState() {
  return {
    items: turnQueue.map((q, i) => ({ commandId: q.commandId, position: i + 1, text: q.text.slice(0, 120) })),
    running: agentBusy,
  };
}
let pendingApprovals = new Map(); // id -> {resolve, request, record, sessionId}
let pendingQuestions = new Map(); // id -> {resolve, q}

// Approval receipts: every gate decision is signed with the per-install key
// and appended to the session, so the record can be verified later.
let approvalKey = null;
function approvalSigningKey() {
  if (!approvalKey) approvalKey = approvalRecord.signingKey(configDir());
  return approvalKey;
}
function recordApproval(pending, decision) {
  if (!pending || !pending.record) return null;
  try {
    const receipt = approvalRecord.makeReceipt(pending.record, { ...decision, key: approvalSigningKey() });
    const sessionId = pending.sessionId || (agent && agent.sessionId);
    if (sessionId) sessionStore.appendReceipt(sessionId, receipt);
    return receipt;
  } catch (error) {
    console.error('approval receipt failed:', error && error.message);
    return null;
  }
}
let currentProjectDir = null;
let currentProjectId = null;
let designSiteView = null;
let designSiteRoot = null;
let designSiteUrl = null;
let designSiteEntry = null;
let designWorkspaceOpen = false;
const projectStore = require('../harness/projects');
const webPreviewModule = require('./web-preview-service.js');
const webPreviewService = webPreviewModule.createWebPreviewService();

// ---- live preview refresh -------------------------------------------------
// Any file change in the watched project bumps previewTouch; getDesignStatus
// mixes it into the preview version, which the Design Studio canvas polls
// (1.2 s), so the canvas reloads itself about a second after a save — no
// terminal, no manual refresh. Vite-style HMR apps hot-update on their own;
// this covers every other stack uniformly. Build outputs and caches are
// skipped so a dev server rebuilding dist/ cannot cause a reload loop.
const PREVIEW_WATCH_IGNORE = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', 'coverage', '.od', '.muse']);
let previewTouch = 0;
let previewWatcher = null;
let previewWatchRoot = null;
let previewWatchTimer = null;

function stopPreviewWatcher() {
  if (previewWatchTimer) { clearTimeout(previewWatchTimer); previewWatchTimer = null; }
  if (previewWatcher) { try { previewWatcher.close(); } catch {} previewWatcher = null; }
  previewWatchRoot = null;
}

function startPreviewWatcher(root) {
  const target = root ? path.resolve(root) : null;
  if (!target || previewWatchRoot === target) return;
  stopPreviewWatcher();
  try {
    previewWatcher = fs.watch(target, { recursive: true }, (_event, file) => {
      const parts = String(file || '').split(/[\\/]/);
      if (parts.some(part => PREVIEW_WATCH_IGNORE.has(part) || part.endsWith('.tmp') || part.endsWith('.log'))) return;
      if (previewWatchTimer) clearTimeout(previewWatchTimer);
      // debounced: one save can touch several files (formatters touch more)
      previewWatchTimer = setTimeout(() => { previewWatchTimer = null; previewTouch++; }, 700);
    });
    previewWatchRoot = target;
  } catch { /* watching is best-effort; revision polling still applies */ }
}

// The agent's preview_run / preview_status tools drive the SAME service the
// canvas uses (harness/preview-tools.ts): one managed process, no terminal.
// Starting is never blocked on agentBusy — the agent is busy by definition
// when it asks; the sentinel approval flow is the gate instead.
require('../harness/preview-tools.ts').configurePreviewService({
  status: () => {
    const detected = webPreviewService.inspect(currentProjectDir);
    return webPreviewModule.mergePreviewStatus(detected, webPreviewService.status());
  },
  start: async ({ relativeDir, open } = {}) => {
    if (!currentProjectDir) return { ok: false, error: 'No project folder is selected.' };
    const detected = webPreviewService.inspect(currentProjectDir);
    const selectedApp = (detected.apps || []).find(app => app.relativeDir === (relativeDir || detected.relativeDir));
    if (!detected.available || !selectedApp) return { ok: false, error: detected.reason || 'No runnable web script was found.' };
    const running = webPreviewService.status();
    if (running.running && path.resolve(running.projectDir || '') === path.resolve(currentProjectDir)) {
      return { ok: true, ...running, note: `The managed preview is already running at ${running.url}.` };
    }
    await stopPreviewForProjectChange(currentProjectDir);
    const result = await webPreviewService.start(currentProjectDir, selectedApp.relativeDir);
    if (!result?.ok) return { ...(result || {}), webPreview: webPreviewService.status() };
    startPreviewWatcher(currentProjectDir);
    const after = webPreviewService.status();
    if (open !== false && !designWorkspaceOpen && after.url) {
      try { await shell.openExternal(after.url); } catch {}
    }
    return {
      ok: true,
      ...after,
      note: `Managed preview at ${after.url}: shown in the Design Studio canvas, which refreshes within about a second of any file change. action=stop ends it; nothing is left running in a terminal.`,
    };
  },
  stop: () => webPreviewService.stop(),
});

function stopPreviewForProjectChange(nextDir) {
  const preview = webPreviewService.status();
  if (preview.running && path.resolve(preview.projectDir || '') !== path.resolve(nextDir || '')) {
    return webPreviewService.stop().catch(error => console.error('web preview stop failed:', error.message));
  }
  return Promise.resolve();
}

function ensureConfigFile() {
  const file = userConfigFile();
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // packaged build seeds from bundled template (carries the build-time config);
  // dev falls back to config.example.toml
  let src = null;
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    const template = path.join(process.resourcesPath, 'template.toml');
    if (fs.existsSync(template)) src = template;
  }
  if (!src) {
    const example = path.join(__dirname, '..', '..', 'config.example.toml');
    if (fs.existsSync(example)) src = example;
  }
  if (src) fs.copyFileSync(src, file);
  return file;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 780,
    minWidth: 700,
    minHeight: 480,
    icon: path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    backgroundColor: '#f2f3f2',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    try {
      // Force-raise: always-on-top for the first moment pulls the window
      // above anything covering it, then we drop the flag.
      mainWindow.setAlwaysOnTop(true);
      mainWindow.show();
      mainWindow.focus();
      setTimeout(() => { try { mainWindow.setAlwaysOnTop(false); } catch {} }, 1500);
      appendBootLog(`window shown: bounds=${JSON.stringify(mainWindow.getBounds())} visible=${mainWindow.isVisible()}`);
      setTimeout(() => {
        try {
          appendBootLog(`+1s check: visible=${mainWindow.isVisible()} minimized=${mainWindow.isMinimized()} focused=${mainWindow.isFocused()} bounds=${JSON.stringify(mainWindow.getBounds())}`);
        } catch {}
      }, 1000);
    } catch {}
  });
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    appendBootLog(`renderer load FAILED: ${code} ${desc} ${url}`);
  });
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    appendBootLog(`renderer GONE: ${JSON.stringify(details)}`);
  });

  // Navigation/popup policy: this is a single-page local app. Deny everything
  // that is not our own page; hand real http(s) links to the system browser.
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (isRendererUrl(url)) return;
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.session.setPermissionRequestHandler((_wc, permission, cb) => cb(false));
  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function hideDesignSiteView() {
  if (designSiteView && !designSiteView.webContents.isDestroyed()) designSiteView.setVisible(false);
}

async function handleLocalSiteRequest(request) {
  try {
    const url = new URL(request.url);
    if (url.hostname !== 'local' || !designSiteRoot) return new Response('Local site unavailable', { status: 404 });
    const relative = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    if (!relative || relative.includes('\\') || relative.includes(':') || relative.includes(String.fromCharCode(0)) || relative.split('/').some(part => !part || part === '.' || part === '..')) return new Response('Invalid site path', { status: 400 });
    const root = fs.realpathSync(designSiteRoot);
    const target = fs.realpathSync(path.resolve(root, relative));
    if (!target.startsWith(root + path.sep) || !fs.statSync(target).isFile()) return new Response('Site file not found', { status: 404 });
    return net.fetch(pathToFileURL(target).href, { cache: 'no-store' });
  } catch (error) {
    appendBootLog(`local site preview failed: ${String(error && error.stack || error)}`);
    return new Response('Local site file could not be loaded.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

async function showDesignSiteView(url, localRoot) {
  if (!mainWindow) throw Error('Muse window is unavailable.');
  let target = String(url || '').trim();
  if (localRoot) {
    const selected = fs.realpathSync(localRoot);
    const selectedStat = fs.statSync(selected);
    const root = selectedStat.isDirectory() ? selected : path.dirname(selected);
    const entry = selectedStat.isDirectory() ? (fs.existsSync(path.join(root, 'index.html')) ? 'index.html' : '') : path.basename(selected);
    if (!selectedStat.isDirectory() && !/\.html?$/i.test(entry)) throw Error('Choose an HTML file or a folder containing index.html.');
    if (!entry) throw Error('The selected folder needs an index.html file.');
    designSiteRoot = root;
    designSiteEntry = entry;
    designSiteUrl = null;
    target = `muse-site://local/${entry}`;
  } else {
    let parsed;
    try { parsed = new URL(target); } catch { throw Error('Enter a valid website address, including https://.'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw Error('Only http:// and https:// website addresses are supported.');
    designSiteRoot = null;
    designSiteEntry = null;
    designSiteUrl = parsed.href;
    target = parsed.href;
  }
  if (!designSiteView || designSiteView.webContents.isDestroyed()) {
    designSiteView = new WebContentsView({ webPreferences: { partition: 'muse-design-site', contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
    designSiteView.webContents.setWindowOpenHandler(({ url: popupUrl }) => {
      if (/^https?:\/\//i.test(popupUrl)) shell.openExternal(popupUrl);
      return { action: 'deny' };
    });
    designSiteView.webContents.on('will-navigate', (event, navigationUrl) => {
      const scheme = (() => { try { return new URL(navigationUrl).protocol; } catch { return ''; } })();
      if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'muse-site:') event.preventDefault();
    });
    designSiteView.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    designSiteView.webContents.session.webRequest.onBeforeRequest({ urls: ['file://*/*'] }, (_details, callback) => callback({ cancel: true }));
    mainWindow.contentView.addChildView(designSiteView);
  }
  designSiteUrl = target;
  await designSiteView.webContents.loadURL(target);
  designSiteView.setVisible(false);
  return { ok: true, url: target, local: !!localRoot };
}

// IPC caller check: only our own top-level renderer frame may invoke handlers.
// Comparison is resilient rather than exact: file URLs differ in drive-letter
// case, slash direction and percent-encoding depending on how the page loaded.
const RENDERER_PATH = path.resolve(__dirname, '..', 'renderer', 'index.html').replace(/\\/g, '/').toLowerCase();

function isRendererUrl(u) {
  try {
    const url = new URL(String(u));
    if (url.protocol !== 'file:') return false;
    let p = decodeURIComponent(url.pathname).replace(/\\/g, '/').toLowerCase();
    if (/^\/[a-z]:/.test(p)) p = p.slice(1);          // file:///D:/... -> d:/...
    p = p.replace(/\/{2,}/g, '/');                     // collapse doubled slashes
    return p === RENDERER_PATH;
  } catch { return false; }
}

function trustedSender(e) {
  try {
    const f = e.senderFrame;
    if (!f || f.parent) return false;                  // sub-frames never trusted
    if (!isRendererUrl(f.url)) return false;
    // Sender must be our main window's webContents (not devtools/other windows).
    return mainWindow && !mainWindow.isDestroyed() && e.sender === mainWindow.webContents;
  } catch (err) {
    console.error('[ipc] sender check exception:', err && err.message);
    return false;
  }
}
function requireTrusted(e) {
  if (!trustedSender(e)) {
    // Diagnostic only — never logs payloads, just channel + frame URL shape.
    let frameUrl = 'unknown';
    try { frameUrl = String(e.senderFrame && e.senderFrame.url || 'no-frame'); } catch { frameUrl = 'frame-error'; }
    console.error(`[ipc] rejected caller: frame=${frameUrl}`);
    throw new Error('untrusted IPC caller');
  }
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function secureConfig() {
  const cfg=loadConfig();
  const credentials=require('../harness/credentials').vault(safeStorage,configDir());
  const saved=credentials.read();
  const research=cfg.research||{};
  // Research keys are secrets too: move them out of config.toml into the
  // encrypted vault, the same way the chat and embedding keys are handled.
  if (cfg.llm.api_key || cfg.memory.embed_api_key || research.semantic_scholar_api_key || research.openalex_api_key) {
    credentials.write({...saved,
      ...(cfg.llm.api_key ? {llm:cfg.llm.api_key, llm_origin: originOf(cfg.llm.base_url) || saved.llm_origin || ''} : {}),
      ...(cfg.memory.embed_api_key ? {embed:cfg.memory.embed_api_key} : {}),
      ...(research.semantic_scholar_api_key ? {research_s2: research.semantic_scholar_api_key} : {}),
      ...(research.openalex_api_key ? {research_openalex: research.openalex_api_key} : {}),
    });
    cfg.llm.api_key=''; cfg.memory.embed_api_key='';
    research.semantic_scholar_api_key=''; research.openalex_api_key='';
    require('../harness/configWrite').writeSections(cfg,cfg._configFile);
  }
  const keys=credentials.read();
  cfg.llm.api_key=keys.llm || ''; cfg.memory.embed_api_key=keys.embed || '';
  cfg.llm.key_origin=keys.llm_origin || '';
  cfg.research={...(cfg.research||{})};
  cfg.research.semantic_scholar_api_key=keys.research_s2 || '';
  cfg.research.openalex_api_key=keys.research_openalex || '';
  cfg.research.key_set=!!keys.research_s2;
  cfg.research.openalex_key_set=!!keys.research_openalex;
  return cfg;
}

// ---- tray + desktop notifications (Antigravity pattern) ----
let tray = null;
let trayBusy = false;         // last known busy state pushed to tray
let quitting = false;         // true only when tray Quit is chosen

function windowUnfocused() {
  return !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized() || !mainWindow.isFocused();
}

function notify(title, body) {
  try {
    if (!Notification.isSupported()) return;
    if (!windowUnfocused()) return;          // focused: skip, chat visible
    const n = new Notification({ title, body, silent: false });
    n.on('click', () => { try { showMainWindow(); } catch {} });
    n.show();
  } catch {}
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function buildTray() {
  try {
    const iconPath = path.join(__dirname, '..', '..', 'build', 'icon.ico');
    let image = null;
    try { image = nativeImage.createFromPath(iconPath); } catch {}
    if (!image || image.isEmpty()) image = nativeImage.createEmpty();
    if (image && !image.isEmpty()) image = image.resize({ width: 16, height: 16 });
    tray = new Tray(image);
    tray.setToolTip('Muse Agent');
    updateTray();
    tray.on('click', () => showMainWindow());
  } catch (e) {
    console.error('[tray] failed:', e.message);
    tray = null;
  }
}

function updateTray() {
  if (!tray || tray.isDestroyed()) return;
  const label = agentBusy ? 'Muse: working…' : 'Muse: idle';
  const cancelState = agentBusy ? 'enabled' : 'disabled';
  tray.setContextMenu(Menu.buildFromTemplate([
    { label, enabled: false },
    { type: 'separator' },
    { label: 'Show window', click: () => showMainWindow() },
    { label: 'New session', enabled: !agentBusy, click: () => { if (agentBusy) return; agent && agent.reset(); send('session-reset', {}); } },
    { label: 'Cancel current turn', enabled: agentBusy, click: () => { if (agent && agentBusy) agent.requestCancel(); } },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; try { mainWindow && mainWindow.close(); app.quit(); } catch {} } },
  ]));
  tray.setToolTip(label);
}

function setBusyState(busy) {
  agentBusy = busy;
  if (busy !== trayBusy) { trayBusy = busy; updateTray(); }
}

// MCP servers start once per app run (Antigravity-style tool extensibility).
// Idempotent; failures degrade to no MCP tools, never block the agent.
let mcpStarted = false;
let mcpPromise = null;
function ensureMcp(cfg) {
  if (mcpStarted) return mcpPromise;
  if (!cfg.mcp || !Array.isArray(cfg.mcp.servers) || !cfg.mcp.servers.length) {
    mcpStarted = true; mcpPromise = Promise.resolve([]);
    return mcpPromise;
  }
  mcpStarted = true;
  mcpPromise = require('../harness/mcp').startMcpServers(cfg, (msg) => {
    console.log(msg);
    send('agent-event', { type: 'info', text: msg });
  }).catch(() => []);
  return mcpPromise;
}

async function mkAgent(opts = {}) {
  const cfg = secureConfig();
  memoryError = null;
  await ensureMcp(cfg);   // tool discovery must precede tool registry build
  const a = new Agent(cfg, {
    approver: (request) => new Promise((resolve) => {
      const id = crypto.randomUUID();
      const built = approvalRecord.buildRequest(request, {
        id,
        sessionId: a && a.sessionId,
        projectDir: currentProjectDir,
        mode: a && a.sentinel && a.sentinel.mode,
        timeoutS: cfg.approval_timeout_s || 3600,
      });
      let record = null;
      try { record = approvalRecord.publicRecord(built, approvalSigningKey()); }
      catch (error) { console.error('approval signing failed:', error && error.message); }
      const entry = {
        resolve, request, record: built, sessionId: a && a.sessionId, agent: a,
        finish: (decision) => recordApproval(entry, decision),
      };
      pendingApprovals.set(id, entry);
      notify('Muse needs approval', `Tool "${request.tool}" is waiting for you${request.subagent ? ' (subagent)' : ''}`);
      const canRemember = !!(a && a.sentinel && typeof a.sentinel.rememberKey === 'function' && a.sentinel.rememberKey(request));
      send('approval-request', { id, tool: request.tool, args: request.args, subagent: !!request.subagent, subagentId: request.subagentId, record, canRemember });
    }),
    questionAsker: (q) => new Promise((resolve) => {
      const id = crypto.randomUUID();
      pendingQuestions.set(id, { resolve, q });
      send('agent-question', { id, question: q.question, options: q.options || [], subagent: !!q.subagent, subagentId: q.subagentId });
    }),
    onEvent: (ev) => {
      // Memory hiccups are recoverable; do not let the UI treat them as fatal.
      if (ev && ev.type === 'error' && typeof ev.text === 'string' && /^memory:/.test(ev.text)) {
        send('agent-event', { ...ev, type: 'info' });
        return;
      }
      // Desktop notifications (Antigravity pattern): surface approval requests
      // and turn completion when the window is unfocused/minimized.
      if (ev && ev.type === 'done') notify('Muse finished', 'Turn complete.');
      // Text-artifact execution profile: a runtime that answers inline instead
      // of writing files still lands its deliverable in the workspace.
      if (ev && ev.type === 'message' && typeof ev.text === 'string' && ev.text.includes('<artifact')
        && design.isDesignProject(currentProjectDir) && !ev.subagent) {
        try {
          const captured = design.captureArtifacts(currentProjectDir, ev.text);
          if (captured.written.length) send('design-artifact', { written: captured.written, artifact: captured.artifact });
        } catch (error) { console.error('artifact capture failed:', error && error.message); }
      }
      send('agent-event', ev);
    },
  });
  a.projectId = currentProjectId;
  // Restore project scope + grants from previous agent (settings/scope rebuilds).
  if (opts.projectDir) a.setProjectScope(opts.projectDir);
  if (opts.history) a.history = opts.history;
  if (opts.sessionId) a.sessionId = opts.sessionId;
  if (opts.tainted) a.tainted = opts.tainted;
  if (opts.memoryTurnId) a.lastMemoryTurnId = opts.memoryTurnId;
  // Approval expiry: surface it, clear UI state, unblock composer.
  a.sentinel.onExpiry((request) => {
    // Sentinel passes the original request object. Remove only its matching
    // entries so stale timeouts cannot block model changes after a turn ends.
    // Resolve before the receipt: a receipt failure must never leave the
    // prompt unanswered or the approval half-removed.
    for (const [id, pending] of pendingApprovals) {
      if (pending.request !== request) continue;
      pendingApprovals.delete(id);
      pending.resolve(false);
      let receipt = null;
      try { receipt = recordApproval(pending, { decision: 'deny', decidedBy: 'timeout' }); } catch { receipt = null; }
      send('approval-expired', { id, receipt });
    }
  });
  // memory layer (R-49 host contract) — only when enabled; failures degrade to memoryless
  if (cfg.memory && cfg.memory.enabled && !opts.skipMemory) {
    try {
      const { MemoryLayer } = require('../memory/layer');
      // Adaptive ranking, adaptive budget and query clustering are always on
      // in the app, whatever an older config.toml says.
      const memCfg = { ...cfg, memory: { ...cfg.memory, ...ALWAYS_ON_MEMORY_FLAGS } };
      const mem = new MemoryLayer(memCfg, {
        dataDir: path.join(configDir(), 'memory'),
        cwd: opts.projectDir || null,
        allowFolderScope: true,
      });
      a.attachMemory(mem);
      // Memories embedded by another model cannot be recalled with this one.
      // The built-in model is free, so re-embed them now instead of leaving
      // memory looking empty until someone finds "Re-index memory".
      if (mem.emb.local) {
        setTimeout(() => {
          mem.reindexAllProjects().then(r => {
            if (r && r.reindexed) send('agent-event', { type: 'info', text: `memory: re-indexed ${r.reindexed} memories across ${r.projects} projects for the built-in embedding model` });
          }).catch(err => console.error('memory re-index failed:', err.message));
        }, 5000).unref?.();
      }
    } catch (e) {
      memoryError = e.message;
      console.error('memory layer disabled:', e.message);
      send('agent-event', { type: 'error', text: `memory layer disabled: ${e.message}` });
    }
  }
  return a;
}

const menu = Menu.buildFromTemplate([
  {
    label: 'Muse',
    submenu: [
      { label: 'New session', accelerator: 'CmdOrCtrl+N', click: () => { if(agentBusy)return; agent && agent.reset(); send('session-reset', {}); } },
      { type: 'separator' },
      { role: 'quit' },
    ],
  },
  {
    label: 'View',
    submenu: [
      { role: 'reload' },
      { role: 'toggleDevTools' },
      { type: 'separator' },
      { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  },
  {
    label: 'Help',
    submenu: [
      {
        label: 'Open config folder',
        click: () => { ensureConfigFile(); shell.openPath(configDir()); },
      },
      { label: 'About', click: () => dialog.showMessageBox(mainWindow, {
        type: 'info', title: 'Muse Agent',
        message: `Muse Agent ${app.getVersion()}`, detail: 'Personal AI agent. Tools are approval-gated by Sentinel.',
      }) },
    ],
  },
]);

// ---- host bridge: loopback HTTP API into the running agent ----
// Antigravity-style: external local tools/scripts drive the SAME live agent.
// Bearer-token gated; bind 127.0.0.1 only; off-by-default port (config) or
// ephemeral. Started with the app; failure logs, never blocks startup.
let bridge = null;
async function startBridgeIfConfigured() {
  const cfg = loadConfig();
  const bp = cfg.bridge || {};
  if (bp.enabled === false) return null;          // explicit opt-out
  try {
    const { startBridge } = require('../harness/bridge');
    bridge = await startBridge({
      port: Number(bp.port) || 0,
      deps: {
        getStatus: () => ({
          busy: agentBusy,
          version: app.getVersion ? app.getVersion() : require('../harness/version'),
          sessionId: agent ? agent.sessionId : null,
          projectDir: currentProjectDir,
          tools: agent ? agent.tools.map(t => t.name) : [],
        }),
        send: async (text) => {
          // Reuse the same IPC path logic minus the IPC layer: guard busy twice.
          if (agentBusy) return { ok: false, error: 'Agent busy; wait for current turn.' };
          if (!agent) agent = await mkAgent({ projectDir: currentProjectDir });
          const raw = String(text).slice(0, 100000);
          setBusyState(true);
          try {
            const res = await require('../harness/turns').runTurn({ agent, raw, project: currentProjectId ? projectStore.get(currentProjectId) : null });
            return { ok: true, text: res.text, turns: res.turns };
          } catch (e) {
            send('agent-event', { type: 'error', text: String(e && e.message || e) });
            return { ok: false, error: String(e && e.message || e) };
          } finally { setBusyState(false); }
        },
        cancel: async () => {
          if (agent && agentBusy) agent.requestCancel();
          return { ok: true };
        },
        reset: async () => {
          require('../harness/turns').resetAgent({ agent, projectDir: currentProjectDir });
          return { ok: true };
        },
        listSessions: async () => sessionStore.listAsync(),
      },
    });
    console.log(`[bridge] host bridge listening on 127.0.0.1:${bridge.port} (token: ${bridge.tokenFile})`);
    return bridge;
  } catch (e) {
    console.error('[bridge] failed to start:', e.message);
    bridge = null;
    return null;
  }
}

app.whenReady().then(async () => {
  protocol.handle('muse-site', handleLocalSiteRequest);
  session.fromPartition('muse-design-site').protocol.handle('muse-site', handleLocalSiteRequest);
  protocol.handle('muse-preview', async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== 'artifact' || !currentProjectDir) return new Response('Preview unavailable', { status: 404 });
      const relative = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
      if (!relative || relative.includes('\\') || relative.includes(':') || relative.includes(String.fromCharCode(0)) || relative.split('/').some(part => !part || part === '.' || part === '..')) return new Response('Invalid preview path', { status: 400 });
      const root = fs.realpathSync(currentProjectDir);
      const target = fs.realpathSync(path.resolve(root, relative));
      if (!target.startsWith(root + path.sep) || !fs.statSync(target).isFile()) return new Response('Preview file not found', { status: 404 });
      return net.fetch(pathToFileURL(target).href, { cache: 'no-store' });
    } catch (error) {
      appendBootLog(`design preview failed: ${String(error && error.stack || error)}`);
      return new Response('Preview file could not be loaded.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  });
  ensureConfigFile();
  Menu.setApplicationMenu(menu);
  createWindow();
  learningService.start();
  boxService.restore().catch(()=>{});
  buildTray();
  startBridgeIfConfigured();
  startUpdateChecks();
  autoCalibrateVoice();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

// ---- updates from GitHub Releases (see app-update.js) ----
// The installed copy downloads and installs in place; the portable exe can
// only point at the release page. Both show the Update button in the navbar.
let notifiedUpdate = '';
const appUpdate = require('./app-update').createAppUpdate({
  app,
  send: (channel, state) => {
    send(channel, state);
    if (state.status !== 'available' || !state.latest || notifiedUpdate === state.latest) return;
    notifiedUpdate = state.latest;
    try {
      if (!Notification.isSupported()) return;
      const n = new Notification({ title: `Muse Agent ${state.latest} is available`, body: 'Open Muse and choose Update.' });
      n.on('click', () => showMainWindow());
      n.show();
    } catch {}
  },
  beforeInstall: () => { quitting = true; },
  log: (...args) => console.log('[update]', ...args),
});
function startUpdateChecks() { if (app.isPackaged) appUpdate.start(); }
ipcMain.handle('app:update-state', () => appUpdate.state());
ipcMain.handle('app:update-download', async () => {
  const state = appUpdate.state();
  if (state.mode === 'download-page') {
    if (state.url) shell.openExternal(state.url);
    return { ok: true, opened: !!state.url };
  }
  return appUpdate.download();
});
ipcMain.handle('app:update-install', () => appUpdate.install());

// ---- About: version, an on-demand update check, and the data folder ----
ipcMain.handle('app:info', () => {
  const running = app.getVersion ? app.getVersion() : '';
  return {
    version: running && running !== '0.0.0' ? running : require('../harness/version'),
    electron: process.versions.electron || '',
    platform: process.platform,
  };
});
ipcMain.handle('app:check-update', async () => {
  try {
    const res = await appUpdate.check();
    if (res.status === 'error') return { ok: false, error: res.error || '' };
    const update = ['available', 'downloading', 'ready'].includes(res.status);
    return { ok: true, current: res.current, latest: res.latest || '', update, url: res.url || '' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});
ipcMain.handle('app:open-data-folder', async () => {
  const dir = app.getPath('userData');
  try { await require('node:fs').promises.mkdir(dir, { recursive: true }); } catch { /* exists or unreadable; openPath reports it */ }
  const err = await shell.openPath(dir);
  return err ? { ok: false, error: String(err) } : { ok: true, path: dir };
});

// First-run vibe calibration: if no answer-style profile exists yet and the
// machine has prior AI conversations (ChatGPT export/caches, Claude Code
// transcripts, Muse sessions), learn the user's preferred answer style in the
// background so Muse matches their vibe from the first message. Local-only;
// style metrics, never content. Skip when disabled (voice:reset) or when a
// profile already exists — recalibration is explicit from the palette.
function autoCalibrateVoice() {
  const run = () => {
    try {
      const voice = require('../harness/voice');
      if (voice.isDisabled() || voice.status().calibrated) return;
      // Off-thread: the scan reads every local chat and must not stall the UI.
      runVoiceCalibration().then((res) => {
        if (!res || !res.ok) return;
        send('agent-event', {
          type: 'info',
          text: `answer style learned locally from ${res.messages} messages in your previous AI conversations (ChatGPT/Claude/Codex/Cline/Muse)${res.liked && res.liked.count ? `: including ${res.liked.count} answers you accepted most`: ''}. "Learn my style" in the sidebar re-reads every local chat on demand.`,
        });
      }).catch(() => { /* calibration must never disturb the app */ });
    } catch { /* calibration must never disturb the app */ }
  };
  setTimeout(run, 12 * 1000).unref?.();   // first-run only; cheap when a profile exists
}

let shutdownDrain = null;
let shutdownReady = false;
app.on('before-quit', event => {
  if (shutdownReady) return;
  boxService.close();
  windowsService.release();
  if (bridge) { try { bridge.close(); } catch {} }
  if (shutdownDrain) { event.preventDefault(); return; }
  // Start the buffered session extraction before close takes its drain
  // snapshot; endSessionExtract registers it synchronously before awaiting.
  if (agent && agent.memory) agent.endSessionExtract().catch(error => console.error('memory shutdown extraction failed:', error.message));
  const memoryDrain = agent && agent.memory ? agent.memory.close() : null;
  agent?.requestCancel();
  const result = Promise.allSettled([memoryDrain,learningService.close(),webPreviewService.close(),sandboxService.status().then(status=>
    ['running','paused'].includes(status.state)?sandboxService.stop():null)]);
  if (result && typeof result.then === 'function') {
    event.preventDefault();
    setBusyState(true);
    shutdownDrain = result.catch(error => console.error('memory shutdown drain failed:', error.message))
      .finally(() => { shutdownReady = true; app.quit(); });
  }
});

app.on('window-all-closed', () => {
  // Keep running in the tray so background learning continues.
});

// ---- ipc surface (registered in preload) ----
// ipcMain is declared with the electron imports at the top of this file: a
// declaration down here left every handler above it in the temporal dead zone,
// which killed module load at the first ipcMain.handle and left the whole app
// with 'No handler registered' errors.
let sandboxService = null;
const windowsService = require('./windows-service.ts').createWindowsService({
  ipcMain, requireTrusted,
  busy:()=>agentBusy||pendingApprovals.size>0||pendingQuestions.size>0,
  useHost:()=>sandboxService?.useHost?.(),
});
// Visual check host for visual_render: loads rendered pages in a hidden window
// and captures their contact sheets (installed like the Windows desktop; a
// headless run has no capture and the check is skipped with a note).
try { require('./visual-look-service.js').createVisualLookService(); } catch (e) { console.error('visual-look host unavailable:', e && e.message); }
function refreshBoxTools() {
  if (!agent || agentBusy) return;
  agent.tools = require('../harness/tools').buildTools(agent.cfg,{mcp:agent.cfg.mcp}).tools;
  agent.toolMap = new Map(agent.tools.map(tool => [tool.name,tool]));
  agent.hasViking = agent.tools.some(tool=>tool.name.startsWith('mcp__viking__'));
}
sandboxService = require('./sandbox-service.ts').createSandboxService({
  ipcMain, requireTrusted, directory:path.join(configDir(),'sandbox'),
  busy:()=>agentBusy||pendingApprovals.size>0||pendingQuestions.size>0,
  refreshTools:refreshBoxTools, cancelAgent:()=>{
    agent?.requestCancel();
    for(const [id,pending] of pendingApprovals){pendingApprovals.delete(id);const receipt=recordApproval(pending,{decision:'deny',decidedBy:'sandbox_stopped'});pending.resolve(false);send('approval-resolved',{id,decision:'deny',reason:'sandbox_stopped',receipt});}
    for(const [id,pending] of pendingQuestions){pendingQuestions.delete(id);pending.resolve({cancelled:true});send('agent-event',{type:'question_resolved',id,cancelled:true});}
  },
  chooseISO:async()=>{const result=await dialog.showOpenDialog(mainWindow,{title:'Choose Ubuntu installation ISO',properties:['openFile'],filters:[{name:'Ubuntu ISO image',extensions:['iso']}]});return result.canceled?null:result.filePaths[0];},
});
const boxService = require('./box-service.ts').createBoxService({
  ipcMain, requireTrusted,
  vault:()=>require('../harness/credentials').vault(safeStorage,configDir()),
  enabled:()=>!!loadConfig().box?.enabled,
  setEnabled:enabled=>{const cfg=secureConfig();cfg.box={...(cfg.box||{}),enabled};require('../harness/configWrite').writeSections(cfg,cfg._configFile||ensureConfigFile());},
  busy:()=>agentBusy||pendingApprovals.size>0||pendingQuestions.size>0,
  refreshTools:refreshBoxTools,
  emit:status=>send('box-status',status),
  openExternal:url=>shell.openExternal(url),
});
const learningService = require('../learning/service.ts').createLearningService({
  ipcMain,requireTrusted,directory:path.join(configDir(),'learning'),sandboxDirectory:path.join(configDir(),'sandbox'),memoryDirectory:path.join(configDir(),'memory'),
  getConfig:secureConfig,getAgent:()=>agent,getScope:()=>currentProjectId?'project:'+currentProjectId:'personal',getProjectId:()=>currentProjectId,
  sessions:sessionStore,sandbox:sandboxService,busy:()=>agentBusy||pendingApprovals.size>0||pendingQuestions.size>0,
  systemIdleSeconds:()=>app.isReady()?powerMonitor.getSystemIdleTime():0,emit:status=>send('learning-status',status),
});

ipcMain.handle('agent:send', async (e, text, commandId) => {
  requireTrusted(e);
  learningService.touch();
  const raw = String(text || '').slice(0, 100000);
  const cmdId = commandId ? String(commandId) : '';
  // Idempotent dispatch: a commandId that already ran (this process, or a
  // previous one via its receipt) is acknowledged — never executed twice.
  if (cmdId && completedCommands.has(cmdId)) return { ...completedCommands.get(cmdId), deduped: true };
  if (cmdId && turnQueue.some(q => q.commandId === cmdId)) {
    return { ok: true, queued: true, position: turnQueue.findIndex(q => q.commandId === cmdId) + 1 };
  }
  if (!agent) agent = await mkAgent({ projectDir: currentProjectDir });
  let ownsRun = false;   // only the invocation executing turns may clear the busy flag
  try {
    // /good /bad — grade the most recent graded-eligible turn (R-49 obligation 6)
    const gradeMatch = /^(\/good|\/bad)\s*$/i.exec(raw.trim());
    if (gradeMatch && agentBusy) return {ok:false,error:'Agent busy; wait for current turn.'};
    if (gradeMatch && agent.lastMemoryTurnId) {
      const r = /^\/good$/i.test(gradeMatch[1]) ? 1 : 0;
      const res = agent.memory
        ? agent.memory.grade(agent.lastMemoryTurnId, r)
        : { ok: false, reason: 'memory_disabled' };
      const note = res.ok
        ? `memory: grade r=${r} recorded${res.applied === false ? ' (baseline: recorded, not applied)' : ''}`
        : `memory: grade not accepted (${res.reason})`;
      send('agent-event', { type: 'info', text: note });
      return { ok: true, text: note, turns: 0 };
    }
    if (gradeMatch && !agent.lastMemoryTurnId) {
      const note = 'memory: no gradeable turn in this session yet';
      send('agent-event', { type: 'info', text: note });
      return { ok: true, text: note, turns: 0 };
    }
    // /compact — force context compaction now (summarize old turns via LLM)
    if (/^\/compact\s*$/i.test(raw.trim())) {
      if (agentBusy) return {ok:false,error:'Agent busy; wait for current turn.'};
      const compacted = await agent.compactHistory(true);
      const note = compacted
        ? `context compacted (${agent.estimateHistoryTokens()} tokens in context now)`
        : 'context already small; nothing to compact';
      send('agent-event', { type: 'info', text: note });
      return { ok: true, text: note, turns: 0 };
    }
    refreshBoxTools();
    // Queue behind the active run instead of rejecting (queue_after_active);
    // the loop below is the drain — it keeps running queued messages in order
    // until the queue is empty. The IPC returns with the first turn's result;
    // later turns stream through the same agent-event channel as always.
    if (agentBusy) {
      turnQueue.push({ commandId: cmdId, text: raw, project: currentProjectId ? projectStore.get(currentProjectId) : null });
      send('queue-update', queueState());
      return { ok: true, queued: true, position: turnQueue.length };
    }
    ownsRun = true;
    let result = null;
    for (let first = true; ; first = false) {
      const item = first
        ? { commandId: cmdId, text: raw, project: currentProjectId ? projectStore.get(currentProjectId) : null }
        : turnQueue.shift();
      if (!item) break;
      if (!first) {
        send('agent-event', { type: 'queue_started', commandId: item.commandId });
        send('queue-update', queueState());
      }
      setBusyState(true);
      try {
        const res = await require('../harness/turns').runTurn({ agent, raw: item.text, project: item.project, commandId: item.commandId });
        if (item.commandId) {
          completedCommands.set(item.commandId, { ok: true, text: res.text, turns: res.turns });
          if (completedCommands.size > 100) completedCommands.delete(completedCommands.keys().next().value);
        }
        if (first) result = { ok: true, text: res.text, turns: res.turns, usage: res.usage || null };
        // A cancelled turn ends the drain: the remaining queue was dropped by
        // the same Stop press, so nothing else may start.
        if (res.cancelled) { turnQueue.length = 0; send('queue-update', queueState()); break; }
      } catch (err) {
        send('agent-event', { type: 'error', text: String(err && err.message || err) });
        if (first) result = { ok: false, error: String(err && err.message || err) };
      }
    }
    return result;
  } finally {
    if (ownsRun) {
      setBusyState(false);
      // Lesson publishing runs AFTER the turn, never during it: it writes the
      // learning store and can call the embedding provider, and running that
      // alongside a streaming response contended with the run and made the
      // whole app feel slower. Lessons published now apply from the next turn.
      learningService.flush().catch(()=>{});
    }
  }
});

ipcMain.handle('agent:reset', async (e) => {
  requireTrusted(e);
  if (agentBusy) return {ok:false,error:'Agent busy'};
  if (agent) {
    // Session-end extraction must not block the UI reset: agent.reset()
    // snapshots the events and extracts in the background (fire-and-forget
    // by contract — failures log, never throw).
    require('../harness/turns').resetAgent({ agent, projectDir: currentProjectDir });
  }
  // A folder attached in General belongs to that one session (loading a
  // General session also starts without one), so a new General session
  // starts clean and Design asks for a folder instead of showing the last
  // session's pages. A project keeps its own folder.
  const clearFolder = !currentProjectId && !!currentProjectDir;
  if (clearFolder) { await stopPreviewForProjectChange(null); currentProjectDir = null; }
  if (!agent) agent = await mkAgent({ projectDir: currentProjectDir });
  agent.projectId = currentProjectId;
  if (clearFolder) { agent.setProjectScope(null); agent.replaceDesignContext?.(''); send('project-changed'); }
  sessionStore.save({ id: agent.sessionId, projectId: currentProjectId, title: 'New session', history: agent.history, created: agent.sessionCreated });
  return { ok: true };
});

// Cancel the running turn: aborts the LLM call and unwinds the tool loop.
// Stop means stop: the queued turns are dropped too, otherwise the next
// queued message starts right after the cancel and it looks like nothing
// happened.
ipcMain.handle('agent:cancel', async (e) => {
  requireTrusted(e);
  if (agent && agentBusy) agent.requestCancel();
  if (turnQueue.length) {
    turnQueue.length = 0;
    send('queue-update', queueState());
  }
  return { ok: true };
});

// --- turn queue management (see turnQueue above) ---
ipcMain.handle('queue:cancel', (e, commandId) => {
  requireTrusted(e);
  const i = turnQueue.findIndex(q => q.commandId === String(commandId || ''));
  if (i < 0) return { ok: false, error: 'not queued' };
  turnQueue.splice(i, 1);
  send('queue-update', queueState());
  return { ok: true };
});
ipcMain.handle('queue:move', (e, commandId, dir) => {
  requireTrusted(e);
  const i = turnQueue.findIndex(q => q.commandId === String(commandId || ''));
  const j = i + (dir === 'up' ? -1 : 1);
  if (i < 0 || j < 0 || j >= turnQueue.length) return { ok: false, error: 'cannot move' };
  const [item] = turnQueue.splice(i, 1);
  turnQueue.splice(j, 0, item);
  send('queue-update', queueState());
  return { ok: true };
});
// promote-to-steer: put the item at the head and interrupt the active run so
// the promoted message runs next (the drain loop picks it as the run unwinds).
ipcMain.handle('queue:steer', (e, commandId) => {
  requireTrusted(e);
  const i = turnQueue.findIndex(q => q.commandId === String(commandId || ''));
  if (i < 0) return { ok: false, error: 'not queued' };
  const [item] = turnQueue.splice(i, 1);
  turnQueue.unshift(item);
  if (agentBusy && agent) agent.requestCancel();
  send('queue-update', queueState());
  return { ok: true };
});

// Undo a run's file changes (checkpoint.js restore-safety rules apply: only
// files untouched since the run are restored; the rest are reported).
ipcMain.handle('checkpoint:undo', async (e, runId) => {
  requireTrusted(e);
  try {
    const result = require('../harness/checkpoint').undo(String(runId || ''));
    if (result.ok) {
      const n = result.restored.length, s = result.skipped.length;
      send('agent-event', { type: 'info', text: `undo: ${n} file${n === 1 ? '' : 's'} restored${s ? `, ${s} skipped (changed since the run)` : ''}` });
    }
    return result;
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

// --- data sources (connection registry) & dashboards ---
// Connections resolve server-side; model args carry ids only. Dashboard data
// flows through this process (the interpreter pattern) — the renderer never
// touches database files itself.
ipcMain.handle('datasources:list', (e) => {
  requireTrusted(e);
  return require('../harness/datasources').listConnections();
});
ipcMain.handle('datasources:save', (e, rec) => {
  requireTrusted(e);
  try { return { ok: true, connection: require('../harness/datasources').saveConnection(rec || {}) }; }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('datasources:remove', (e, id) => {
  requireTrusted(e);
  return { ok: require('../harness/datasources').removeConnection(String(id || '')) };
});
ipcMain.handle('datasources:test', (e, id) => {
  requireTrusted(e);
  const ds = require('../harness/datasources');
  const c = ds.getConnection(String(id || ''));
  return c ? ds.testConnection(c) : { ok: false, error: 'no such data source' };
});
// Pick a SQLite file and register it (command palette: "Add SQLite data source").
ipcMain.handle('datasources:add-sqlite', async (e) => {
  requireTrusted(e);
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a SQLite database', properties: ['openFile'],
    filters: [{ name: 'SQLite databases', extensions: ['db', 'sqlite', 'sqlite3'] }, { name: 'All files', extensions: ['*'] }],
  });
  if (picked.canceled || !picked.filePaths[0]) return { ok: false, cancelled: true };
  const ds = require('../harness/datasources');
  const file = picked.filePaths[0];
  const name = path.basename(file).replace(/\.(db|sqlite3?)$/i, '') || 'data source';
  const rec = ds.saveConnection({ name, type: 'sqlite', config: { file } });
  const check = ds.testConnection(rec);
  return { ok: true, connection: rec, healthy: check.ok, error: check.error };
});

ipcMain.handle('dashboards:list', (e) => {
  requireTrusted(e);
  return require('../harness/dashboards').listDashboards();
});
ipcMain.handle('dashboards:get', (e, id) => {
  requireTrusted(e);
  return require('../harness/dashboards').getDashboard(String(id || ''));
});
// Interpreter: re-run every chart's query live (driver read-only, caller caps).
ipcMain.handle('dashboards:data', (e, id) => {
  requireTrusted(e);
  return require('../harness/dashboards').dashboardData(String(id || ''));
});
ipcMain.handle('dashboards:delete', (e, id) => {
  requireTrusted(e);
  return require('../harness/dashboards').removeDashboard(String(id || '')) ? { ok: true } : { ok: false, error: 'not found' };
});

// --- answer-style profile (vibe calibration) ---
// Visual pages written by visual_render: open in the default browser or reveal
// in Explorer. Contained to the selected project so this is not a generic
// "open anything" primitive.
function visualPageTarget(p) {
  const s = String(p || '');
  const direct = path.resolve(s);
  // A rendered page arrives as the absolute path the render returned. Open it
  // when the evidence says it is one of our pages: listed in the Pages
  // registry, or carrying its own <name>.src.html sibling (the render always
  // keeps the source beside the page). Containment by provenance, not by the
  // selected project — so pages open even with no project active.
  if (path.isAbsolute(s) && fs.existsSync(direct)) {
    let registered = false;
    try {
      registered = require('../harness/visual-tools.ts').listPages()
        .some((pg) => path.resolve(String(pg.path || '')) === direct);
    } catch { /* registry unreadable: fall through to project containment */ }
    if (registered || fs.existsSync(direct.replace(/\.html?$/i, '.src.html'))) return direct;
  }
  const root = currentProjectDir ? path.resolve(currentProjectDir) : null;
  const target = root ? path.resolve(root, s) : null;
  if (!root || !target) throw new Error('no project selected and this page is not a registered visual page');
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('not inside the selected project');
  if (!fs.existsSync(target)) throw new Error('no such file');
  return target;
}
ipcMain.handle('visual:open', async (e, p) => {
  requireTrusted(e);
  try { const error = await shell.openPath(visualPageTarget(p)); return error ? { ok: false, error: String(error) } : { ok: true }; }
  catch (error) { return { ok: false, error: String((error && error.message) || error) }; }
});
ipcMain.handle('visual:reveal', async (e, p) => {
  requireTrusted(e);
  try { shell.showItemInFolder(visualPageTarget(p)); return { ok: true }; }
  catch (error) { return { ok: false, error: String((error && error.message) || error) }; }
});
// The page itself, for showing inside the chat and the in-app viewer. Kit
// pages are self-contained, so a sandboxed iframe with an opaque origin can
// run their steppers without any access to the app.
ipcMain.handle('visual:read', (e, p) => {
  requireTrusted(e);
  try {
    const target = visualPageTarget(p);
    const html = fs.readFileSync(target, 'utf8');
    if (html.length > 2 * 1024 * 1024) return { ok: false, error: 'page is too large to show inline' };
    return { ok: true, html };
  } catch (error) { return { ok: false, error: String((error && error.message) || error) }; }
});
// The visual pages registry (~/.muse-agent/visual-pages.json): the Pages view
// lists renders across sessions, thumbnails come from their contact sheets,
// and "remove" only forgets the entry — files stay in the project.
ipcMain.handle('visual:pages', (e) => {
  requireTrusted(e);
  return require('../harness/visual-tools.ts').listPages();
});
ipcMain.handle('visual:page-thumb', (e, id) => {
  requireTrusted(e);
  return require('../harness/visual-tools.ts').pageThumb(String(id || ''));
});
ipcMain.handle('visual:page-forget', (e, id) => {
  requireTrusted(e);
  return require('../harness/visual-tools.ts').forgetPage(String(id || '')) ? { ok: true } : { ok: false, error: 'not found' };
});
// ---- first-run setup: local model servers and the setup card ----
ipcMain.handle('providers:free', (e) => {
  requireTrusted(e);
  return require('../harness/free-providers').publicList();
});
ipcMain.handle('local-models:detect', async (e) => {
  requireTrusted(e);
  return await require('./local-models').detectLocalModels();
});
const setupStateFile = () => path.join(configDir(), 'setup.json');
ipcMain.handle('setup:state', (e) => {
  requireTrusted(e);
  try { return { dismissed: !!JSON.parse(fs.readFileSync(setupStateFile(), 'utf8')).dismissed }; }
  catch { return { dismissed: false }; }
});
ipcMain.handle('setup:dismiss', (e) => {
  requireTrusted(e);
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(setupStateFile(), JSON.stringify({ dismissed: true, at: new Date().toISOString() }));
  return { ok: true };
});

ipcMain.handle('voice:status', (e) => {
  requireTrusted(e);
  return require('../harness/voice').status();
});
// The scan reads every local AI conversation on the machine — run it in a
// worker thread so the window never freezes while it works.
function runVoiceCalibration() {
  const { Worker } = require('worker_threads');
  const path = require('path');
  const workerFile = path.join(__dirname, 'voice-worker.js');
  return new Promise((resolve) => {
    let settled = false;
    let worker = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try { worker && worker.terminate(); } catch { /* already gone */ }
      resolve(value);
    };
    try {
      worker = new Worker(workerFile);
    } catch (error) {
      finish({ ok: false, error: String((error && error.message) || error) });
      return;
    }
    worker.once('message', (message) => {
      if (!message || !message.ok) {
        finish({ ok: false, error: (message && message.error) || 'the scan failed' });
        return;
      }
      finish(message.result);
    });
    worker.once('error', (error) => finish({ ok: false, error: String((error && error.message) || error) }));
    worker.once('exit', (code) => {
      if (!settled) finish({ ok: false, error: `the scan stopped unexpectedly (code ${code})` });
    });
  });
}
ipcMain.handle('voice:calibrate', async (e) => {
  requireTrusted(e);
  return await runVoiceCalibration();
});
ipcMain.handle('voice:rules', (e) => {
  requireTrusted(e);
  return require('../harness/voice').rules();
});
ipcMain.handle('voice:remove-rule', (e, text) => {
  requireTrusted(e);
  try { return { ok: true, ...require('../harness/voice').removeRule(text) }; }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('voice:restore-rules', (e) => {
  requireTrusted(e);
  return { ok: true, ...require('../harness/voice').restoreRules() };
});
ipcMain.handle('voice:reset', (e) => {
  requireTrusted(e);
  return require('../harness/voice').reset();
});

ipcMain.handle('approval:respond', async (e, { id, approved, remember }) => {
  requireTrusted(e);
  const p = pendingApprovals.get(String(id || ''));
  if (!p) return { ok: false, error: 'stale approval' };
  pendingApprovals.delete(String(id));
  // "Allow for this session" remembers this exact command on this agent's
  // sentinel only. A new session builds a new agent, so it never outlives it.
  let remembered = false;
  if (approved && remember === true) {
    try { remembered = !!(p.agent && p.agent.sentinel && p.agent.sentinel.remember(p.request)); } catch { remembered = false; }
  }
  const receipt = recordApproval(p, { decision: approved ? 'allow' : 'deny', decidedBy: 'user' });
  p.resolve(!!approved);
  return { ok: true, receipt, remembered };
});

// Verify one approval record against the install key. The renderer can show
// the decision, the scope it covered and whether the signature still holds.
ipcMain.handle('approval:inspect', async (e, digest) => {
  requireTrusted(e);
  const wanted = String(digest || '');
  if (!/^[0-9a-f]{12,64}$/i.test(wanted)) return { ok: false, error: 'invalid record id' };
  const sessionId = (agent && agent.sessionId) || null;
  if (!sessionId) return { ok: false, error: 'No session is open.' };
  let stored = null;
  try { stored = sessionStore.load(sessionId); } catch { return { ok: false, error: 'Could not read this session.' }; }
  const receipts = (stored && stored.receipts) || [];
  const receipt = receipts.find(r => r.type === 'approval' && String(r.requestDigest || '').startsWith(wanted.toLowerCase()));
  if (!receipt) return { ok: false, error: 'No record with that id in this session.' };
  let valid = false;
  try { valid = approvalRecord.verifyReceipt(receipt, approvalSigningKey()); }
  catch (error) { console.error('approval verify failed:', error && error.message); }
  return { ok: true, receipt, valid };
});

// Run ledger: one row per run, read from the session's durable receipts.
// Newest first; a run whose accept never got a finish is an interrupted run.
ipcMain.handle('runs:list', async (e) => {
  requireTrusted(e);
  const sessionId = (agent && agent.sessionId) || null;
  if (!sessionId) return { ok: true, runs: [] };
  let stored = null;
  try { stored = sessionStore.load(sessionId); } catch { return { ok: false, error: 'Could not read this session.' }; }
  return { ok: true, runs: runLog.runsFromReceipts((stored && stored.receipts) || []) };
});

// One run's detail plus the state of each file it wrote, hashed now: the
// receipt carries the hash the checkpoint left, so "changed since this run"
// is a fact about the disk, not a guess from timestamps.
ipcMain.handle('runs:detail', async (e, runId) => {
  requireTrusted(e);
  const wanted = String(runId || '');
  if (!wanted) return { ok: false, error: 'No run id given.' };
  const sessionId = (agent && agent.sessionId) || null;
  if (!sessionId) return { ok: false, error: 'No session is open.' };
  let stored = null;
  try { stored = sessionStore.load(sessionId); } catch { return { ok: false, error: 'Could not read this session.' }; }
  const run = runLog.runsFromReceipts((stored && stored.receipts) || []).find(r => r.runId === wanted);
  if (!run) return { ok: false, error: 'No run with that id in this session.' };
  const cwd = (agent && agent.projectDir) || currentProjectDir || process.cwd();
  const written = run.files.written.map(entry => {
    const abs = path.isAbsolute(entry.path) ? entry.path : path.resolve(cwd, entry.path);
    if (!entry.hash) return { ...entry, state: 'unrecorded' };
    let current = null;
    try { current = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'); } catch { current = null; }
    return { ...entry, state: current === null ? 'gone' : current === entry.hash ? 'unchanged' : 'changed' };
  });
  return { ok: true, run: { ...run, files: { ...run.files, written } } };
});

ipcMain.handle('question:respond', async (e, { id, answer, cancelled }) => {
  requireTrusted(e);
  const p = pendingQuestions.get(String(id || ''));
  if (!p) return { ok: false, error: 'stale question' };
  pendingQuestions.delete(String(id));
  p.resolve(cancelled ? { cancelled: true } : { answer: String(answer || '') });
  return { ok: true };
});

// Project / no-project scope. '' or null = no-project mode (chat works, reads
// ask per path). A folder path grants automatic reads/listing inside it.
function activateProject(id) {
  const p = id ? projectStore.get(id) : null;
  if (id && !p) throw Error('Project not found');
  stopPreviewForProjectChange(p ? p.folder : null);
  if (agent) agent.persist();
  currentProjectId = p ? p.id : null;
  currentProjectDir = p ? p.folder : null;
  if (agent) { agent.reset(); agent.projectId = currentProjectId; agent.setProjectScope(currentProjectDir); }
  send('project-changed');
  return { ok: true, project: currentProjectDir, projectId: currentProjectId, name: p ? p.name : null };
}
ipcMain.handle('projects:list', async e => { requireTrusted(e); return projectStore.list(); });
ipcMain.handle('projects:update', async (e,id,patch) => {
  requireTrusted(e);
  if(agentBusy)return {ok:false,error:'Agent busy'};
  try{return {ok:true,record:projectStore.update(id,patch || {})};}catch(err){return {ok:false,error:err.message};}
});
ipcMain.handle('projects:create', async (e, name) => {
  requireTrusted(e);
  if (agentBusy) return {ok:false,error:'Agent busy'};
  try { const p=projectStore.create(name); return {...activateProject(p.id),record:p}; }
  catch(err){return {ok:false,error:err.message};}
});
ipcMain.handle('projects:select', async (e,id) => {
  requireTrusted(e);
  if(agentBusy)return {ok:false,error:'Agent busy'};
  try{return activateProject(id || null);}catch(err){return {ok:false,error:err.message};}
});

// --- attachments (PDF + images, OCR'd locally) ---
ipcMain.handle('attachments:pick', async (e) => {
  requireTrusted(e);
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Attach files (PDF or image)',
    properties: ['openFile', 'multiSelections', 'dontAddToRecent'],
    filters: [
      { name: 'PDF and images', extensions: ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] },
      { name: 'PDF', extensions: ['pdf'] },
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] },
    ],
  });
  if (res.canceled || !res.filePaths.length) return { ok: true, cancelled: true, attachments: [] };
  return ingestAttachmentPaths(res.filePaths);
});

// Drag & drop / paste paths arrive from the renderer (files chosen outside
// the dialog) — same ingestion path as the picker.
ipcMain.handle('attachments:add', async (e, paths) => {
  requireTrusted(e);
  const list = Array.isArray(paths) ? paths.map(String).filter(Boolean) : [];
  if (!list.length) return { ok: true, attachments: [] };
  return ingestAttachmentPaths(list);
});

ipcMain.handle('attachments:list', (e) => {
  requireTrusted(e);
  return { ok: true, attachments: require('../harness/attachments').list() };
});

ipcMain.handle('attachments:remove', (e, id) => {
  requireTrusted(e);
  return require('../harness/attachments').remove(String(id || ''));
});

ipcMain.handle('attachments:clear', (e) => {
  requireTrusted(e);
  return require('../harness/attachments').clear();
});

// Stage attachment ids for the next send. The turn path picks them up.
ipcMain.handle('attachments:stage', (e, commandId, ids) => {
  requireTrusted(e);
  return require('../harness/attachments').stage(commandId || 'default', ids);
});

// What can the CURRENT model do with these files?
ipcMain.handle('attachments:capabilities', (e) => {
  requireTrusted(e);
  const caps = require('../harness/model-caps');
  const cfg = agent && agent.cfg ? agent.cfg : loadConfig();
  const modelId = cfg && cfg.llm ? String(cfg.llm.model || '') : '';
  const vision = caps.modelIsVisionCapable(modelId, cfg || {});
  return {
    ok: true, model: modelId, vision,
    ocr_focused: caps.modelIsOcrFocused(modelId),
    ocr_available: require('../harness/ocr').ocrAvailable(),
  };
});

// --- answer feedback (explicit liked / disliked markers) ---
// The latest assistant answer in the live session: what the user is rating.
function latestAssistantAnswer() {
  try {
    const history = agent && agent.history ? agent.history : [];
    for (let i = history.length - 1; i >= 0; i--) {
      const m = history[i];
      if (!m || m.role !== 'assistant') continue;
      const text = typeof m.content === 'string' ? m.content
        : Array.isArray(m.content)
          ? m.content.filter(p => p && p.type === 'text').map(p => p.text).join('\n')
          : '';
      if (text && text.trim()) {
        const turnId = `${agent.sessionId || 'session'}:${i}`;
        return { text, turnId, index: i };
      }
    }
  } catch { /* history may be mid-write */ }
  return { text: '', turnId: '', index: -1 };
}

ipcMain.handle('feedback:grade', async (e, rating) => {
  requireTrusted(e);
  const r = Number(rating) === 1 ? 1 : 0;
  const target = latestAssistantAnswer();
  if (!target.text) return { ok: false, error: 'no answer to grade yet' };
  const feedback = require('../harness/feedback');
  const res = feedback.adaptiveApply({
    sessionId: agent && agent.sessionId ? agent.sessionId : '',
    turnId: target.turnId,
    text: target.text,
  }, r);
  if (!res.ok) return res;
  // A repeat grade of the same turn is a no-op everywhere: no second memory
  // evidence, no second count (a like grades a turn, not a click).
  if (res.deduped) return { ...res, summary: feedback.summary(), memory: null };
  // Memory semantics are unchanged: an eligible turn still updates the
  // adaptive memory evidence exactly as before.
  let memory = null;
  if (agent && agent.memory && agent.lastMemoryTurnId) {
    try { memory = agent.memory.grade(agent.lastMemoryTurnId, r); } catch (err) { memory = { ok: false, error: String(err && err.message || err) }; }
  }
  if (!res.ok) return res;
  const summary = feedback.summary();
  send('agent-event', {
    type: 'info',
    text: r === 1
      ? `answer marked as liked (${summary.liked} liked · ${summary.disliked} disliked)`
      : `answer marked as disliked (${summary.liked} liked · ${summary.disliked} disliked)`,
  });
  return { ...res, summary, memory };
});

// Clipboard writes that always work: the renderer's navigator.clipboard can
// fail in a file:// window without focus and execCommand is deprecated, so the
// main process is the reliable last stop ("copy" must never fail silently).
ipcMain.handle('clipboard:write', (e, text) => {
  requireTrusted(e);
  try { clipboard.writeText(String(text || '')); return true; } catch { return false; }
});

ipcMain.handle('feedback:summary', (e) => {
  requireTrusted(e);
  return require('../harness/feedback').summary();
});

ipcMain.handle('feedback:reset', (e) => {
  requireTrusted(e);
  const res = require('../harness/feedback').reset();
  send('agent-event', { type: 'info', text: 'answer feedback cleared: the adaptive style rules were removed' });
  return res;
});

// Which of these models can see images? (model picker badges)
ipcMain.handle('attachments:modelCaps', (e, models) => {
  requireTrusted(e);
  const caps = require('../harness/model-caps');
  const cfg = agent && agent.cfg ? agent.cfg : loadConfig();
  const out = {};
  for (const m of (Array.isArray(models) ? models : []).slice(0, 200)) {
    const id = String(m || '').trim();
    if (id) out[id] = caps.modelIsVisionCapable(id, cfg || {});
  }
  return out;
});

async function ingestAttachmentPaths(paths) {
  const attachments = require('../harness/attachments');
  const out = [];
  const errors = [];
  for (const p of paths.slice(0, 12)) {
    const res = await attachments.ingestFile(p);
    if (res.ok) out.push(res.attachment);
    else errors.push({ path: p, error: res.error });
  }
  for (const a of out) send('agent-event', { type: 'info', text:
    `attached ${a.name}: ${a.kind === 'pdf' ? `${a.pages || '?'} page(s), text extracted${a.text_method === 'ocr' ? ' by OCR' : ''}`: `text extracted by OCR${a.engine ? ` (${a.engine})` : ''}`}${a.error ? `: ${a.error}`: ''}` });
  return { ok: true, attachments: out, errors };
}

ipcMain.handle('project:browse', async (e) => {
  requireTrusted(e);
  if (agentBusy) return { ok: false, error: 'Agent busy' };
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose project folder',
    properties: ['openDirectory', 'dontAddToRecent'],
    defaultPath: currentProjectDir || undefined,
  });
  if (agentBusy) return { ok: false, error: 'Agent busy' };
  if (res.canceled || !res.filePaths.length) return { ok: false, error: 'cancelled' };
  const p = path.resolve(res.filePaths[0]);
  stopPreviewForProjectChange(p);
  currentProjectDir = p;
  if (currentProjectId) projectStore.setFolder(currentProjectId,p);
  if (agent) agent.setProjectScope(p);
  send('project-changed');
  return { ok: true, project: p };
});

ipcMain.handle('project:set', async (e, dir) => {
  requireTrusted(e);
  if (agentBusy) return { ok: false, error: 'Agent busy' };
  if (dir == null || dir === '') {
    stopPreviewForProjectChange(null);
    currentProjectDir = null;
    if (currentProjectId) projectStore.setFolder(currentProjectId,null);
    if (agent) agent.setProjectScope(null);
    send('project-changed');
    return { ok: true, project: null };
  }
  const p = path.resolve(String(dir));
  let st;
  try { st = await fs.promises.stat(p); } catch { return { ok: false, error: 'folder not found' }; }
  if (!st.isDirectory()) return { ok: false, error: 'not a folder' };
  stopPreviewForProjectChange(p);
  currentProjectDir = p;
  if (currentProjectId) projectStore.setFolder(currentProjectId,p);
  if (agent) agent.setProjectScope(p);
  send('project-changed');
  return { ok: true, project: p };
});

ipcMain.handle('project:get', async (e) => {
  requireTrusted(e);
  return { ok: true, project: currentProjectDir, projectId: currentProjectId, name: currentProjectId ? projectStore.get(currentProjectId)?.name : null };
});

ipcMain.handle('config:get', async (e) => {
  requireTrusted(e);
  ensureConfigFile();
  const cfg = loadConfig();
  return {
    configFile: cfg._configFile || userConfigFile(),
    llm: {
      provider: cfg.llm.provider,
      base_url: cfg.llm.base_url,
      model: cfg.llm.model,
      visible_models: require('./connection-settings.ts').visibleModels(cfg),
      has_key: !!(cfg.llm.api_key || process.env[cfg.llm.api_key_env]),
    },
    sentinel: { mode: cfg.sentinel.mode, deny_rules: cfg.sentinel.deny_rules },
  };
});

ipcMain.handle('sessions:list', async (e) => { requireTrusted(e); return sessionStore.listAsync(); });

// ---- MCP servers (settings UI CRUD) ----
// Config shape (already read by harness/mcp.js startMcpServers):
//   [mcp] servers = ["docs"] ; [mcp.server.docs] command/args/env/timeout_s/enabled
// Saves rewrite config via writeSections, then hot-restart MCP clients and
// rebuild the agent so the new tools are registered for the next turn.
ipcMain.handle('mcp:list', async (e) => {
  requireTrusted(e);
  const cfg = secureConfig();
  const servers = (cfg.mcp && cfg.mcp.server) || {};
  const enabled = (cfg.mcp && cfg.mcp.servers) || [];
  return Object.entries(servers).map(([name, s]) => ({
    name,
    command: s.command || '',
    args: Array.isArray(s.args) ? s.args : [],
    env: Array.isArray(s.env) ? s.env : [],
    timeout_s: s.timeout_s || 60,
    enabled: enabled.includes(name),
    // live status from the registry if this run already connected it
    running: !!(mcpRegistry().get(name) && !mcpRegistry().get(name).dead),
    tools: (mcpRegistry().get(name) || { tools: [] }).tools.length,
  }));
});

function _sanitizeMcpServer(s) {
  const out = {};
  if (typeof s.command !== 'string' || !s.command.trim()) throw new Error('MCP server: command required');
  out.command = s.command.trim();
  out.args = (Array.isArray(s.args) ? s.args : []).map(String).filter(a => a.length);
  out.env = (Array.isArray(s.env) ? s.env : []).map(String).filter(x => /^[^=]+=.+/.test(x));
  const t = Number(s.timeout_s);
  if (Number.isFinite(t) && t > 0) out.timeout_s = t;
  return out;
}

ipcMain.handle('mcp:import-claude', async (e) => {
  requireTrusted(e);
  // One-click setup: read the Claude Desktop config the user already has and
  // hand its servers to the renderer. Read-only; nothing is saved until the
  // user confirms in the settings panel.
  const p = path.join(process.env.APPDATA || '', 'Claude', 'claude_desktop_config.json');
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return { ok: false, error: `No Claude Desktop config at ${p}` }; }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) { return { ok: false, error: `Could not parse that config: ${err.message}` }; }
  const servers = parsed && parsed.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {};
  const entries = Object.entries(servers).map(([name, s]) => ({
    name,
    command: String((s && s.command) || ''),
    args: Array.isArray(s && s.args) ? s.args.map(String) : [],
    env: s && s.env && typeof s.env === 'object' ? Object.entries(s.env).map(([k, v]) => `${k}=${v}`) : [],
  }));
  return { ok: true, entries, path: p };
});

ipcMain.handle('mcp:save', async (e, { name, server, enabled } = {}) => {
  try {
    requireTrusted(e);
    if (agentBusy) throw new Error('Agent busy');
    const cfg = secureConfig();
    cfg.mcp = cfg.mcp || { servers: [], server: {} };
    cfg.mcp.server = cfg.mcp.server || {};
    cfg.mcp.servers = Array.isArray(cfg.mcp.servers) ? [...cfg.mcp.servers] : [];
    const n = String(name || '').trim();
    if (!/^[\w.-]{1,32}$/.test(n)) throw new Error('MCP server name: letters/digits/./-/_, max 32 chars');
    cfg.mcp.server[n] = _sanitizeMcpServer(server || {});
    if (enabled !== false && !cfg.mcp.servers.includes(n)) cfg.mcp.servers.push(n);
    if (enabled === false) cfg.mcp.servers = cfg.mcp.servers.filter(x => x !== n);
    const { writeSections } = require('../harness/configWrite');
    writeSections(cfg, ensureConfigFile());
    await _restartMcpAndRebuildAgent();
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

ipcMain.handle('mcp:remove', async (e, { name } = {}) => {
  try {
    requireTrusted(e);
    if (agentBusy) throw new Error('Agent busy');
    const cfg = secureConfig();
    if (!cfg.mcp || !cfg.mcp.server || !(name in cfg.mcp.server)) return { ok: true };
    delete cfg.mcp.server[name];
    cfg.mcp.servers = (cfg.mcp.servers || []).filter(x => x !== name);
    const { writeSections } = require('../harness/configWrite');
    writeSections(cfg, ensureConfigFile());
    await _restartMcpAndRebuildAgent();
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

function mcpRegistry() { return require('../harness/mcp').registry; }

// Restart MCP clients from the CURRENT config, then rebuild the agent so its
// tool registry picks up new MCP tools. Preserves session/history/taint.
async function _restartMcpAndRebuildAgent() {
  mcpStarted = true;                    // neutralize ensureMcp's idempotency guard
  mcpPromise = null;
  mcpRegistry().clear();
  const cfg = secureConfig();
  if (cfg.mcp && Array.isArray(cfg.mcp.servers) && cfg.mcp.servers.length) {
    mcpPromise = require('../harness/mcp').startMcpServers(cfg, (msg) => {
      console.log(msg);
      send('agent-event', { type: 'info', text: msg });
    }).catch(() => []);
  } else {
    mcpPromise = Promise.resolve([]);
  }
  await mcpPromise;
  if (agent) {
    const keepId = agent.sessionId;
    const keepHist = agent.history;
    const keepTaint = agent.tainted;
    const keepMemTurn = agent.lastMemoryTurnId;
    setBusyState(true);
    try {
      agent.endSessionExtract().catch(() => {});
      if (agent.memory) await agent.memory.close();
      agent = await mkAgent({ projectDir: currentProjectDir, skipMemory: false, history: keepHist && keepHist.length ? keepHist : undefined, sessionId: keepId, tainted: keepTaint, memoryTurnId: keepMemTurn });
    } finally { setBusyState(false); }
  }
  send('agent-event', { type: 'info', text: 'mcp servers updated' });
}

ipcMain.handle('sessions:load', async (e, id) => {
  requireTrusted(e);
  if(agentBusy)return {ok:false,error:'Agent busy'};
  if (!agent) agent = await mkAgent({ projectDir: currentProjectDir });
  try {
    const stored = sessionStore.load(String(id));
    if (!stored) throw Error('Session not found');
    const project = stored.projectId ? projectStore.get(stored.projectId) : null;
    currentProjectId = project ? project.id : null;
    currentProjectDir = project ? project.folder : null;
    agent.setProjectScope(currentProjectDir);
    const s = await agent.restore(String(id));
    // Cross-restart idempotency: commandIds that finished in this session's
    // receipts must never re-execute on a resend.
    for (const r of s.receipts || []) {
      if (r.status === 'run_finished' && r.commandId && !completedCommands.has(r.commandId)) {
        completedCommands.set(r.commandId, { ok: true, turns: 0, text: '(completed before restart)' });
      }
    }
    // Crash-safe resume: a run_accepted with no run_finished means the app
    // died mid-run. The context is intact — surface it instead of losing it.
    if (agent.interruptedRun) {
      send('agent-event', {
        type: 'info',
        text: `previous run was interrupted (crash or quit): its context is preserved; resend the task to continue`,
      });
    }
    // replay the restored transcript into the renderer
    const asText = (content) => {
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) {
        return content.filter(p => p && p.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n\n');
      }
      return '';
    };
    for (const m of s.history || []) {
      if (m.role === 'user') send('agent-event', { type: 'restored_user', text: asText(m.content) });
      else if (m.role === 'assistant' && m.content) send('agent-event', { type: 'restored_assistant', text: asText(m.content) });
      else if (m.role === 'tool') {
        let result;
        try { result = JSON.parse(m.content); } catch { result = undefined; }
        send('agent-event', { type: 'restored_tool', name: m.name || 'tool', result });
      }
    }
    return { ok: true, title: s.title, turns: (s.history || []).length };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
});

ipcMain.handle('sessions:delete', async (e, id) => {
  requireTrusted(e);
  if (agent && agent.sessionId === id) { agent.reset(); agent.sessionId = null; }
  return { ok: sessionStore.remove(String(id)) };
});

// Permission mode (Claude Code-style): ask | accept_edits | plan | auto.
// Persists to config AND flips the live agent's sentinel mid-session; the
// pending approvals are re-evaluated against the successfully persisted mode.
ipcMain.handle('sentinel:setMode', async (e, mode) => {
  requireTrusted(e);
  if (!['ask', 'accept_edits', 'plan', 'auto'].includes(mode)) return { ok: false, error: 'invalid mode' };
  const cfg = loadConfig();
  cfg.sentinel = cfg.sentinel || {};
  cfg.sentinel.mode = mode;
  const { writeSections } = require('../harness/configWrite');
  writeSections(cfg, cfg._configFile || ensureConfigFile());
  if (agent) {
    agent.sentinel.setMode(mode);
    for (const [id, pending] of pendingApprovals) {
      const verdict = agent.sentinel.decide(pending.request);
      if (verdict.decision === 'ask') continue;
      pendingApprovals.delete(id);
      const receipt = pending.finish ? pending.finish({ decision: verdict.decision === 'allow' ? 'allow' : 'deny', decidedBy: 'mode_changed' }) : null;
      pending.resolve(verdict.decision === 'allow');
      send('approval-resolved', { id, decision: verdict.decision, reason: 'mode_changed', receipt });
    }
  }
  send('agent-event', { type: 'info', text: `sentinel mode → ${cfg.sentinel.mode}` });
  return { ok: true, mode: cfg.sentinel.mode };
});

// ---- settings ----
const { fetchModels, originOf } = require('../harness/models');
const { apiKey: apiKeyOf } = require('../harness/config');

// The research orchestrator (PaperOrchestra shape): plan -> search -> read ->
// draft -> critique -> revise. Runs in main so it uses the vault-backed
// config (the renderer's key never reaches it, and neither does the topic
// reach a third party beyond the searches it asks for).
let briefRunning = false;
ipcMain.handle('research:brief', async (e, payload = {}) => {
  requireTrusted(e);
  if (briefRunning) return { ok: false, error: 'a research brief is already running' };
  const topic = String(payload.topic || '').trim();
  if (!topic) return { ok: false, error: 'a topic is required' };
  briefRunning = true;
  try {
    const cfg = secureConfig();
    const { runBrief } = require('../harness/research-brief');
    const { Sentinel } = require('../harness/sentinel');
    const sentinel = new Sentinel(cfg);
    const ctx = { cfg, sentinel, tainted: false, netPolicy: { allowLocal: false } };
    const result = await runBrief(cfg, {
      topic,
      goal: String(payload.goal || '').slice(0, 400),
      maxPapers: Math.min(10, Math.max(2, Number(payload.papers) || 6)),
      maxRounds: Math.min(3, Math.max(0, Number(payload.rounds ?? 2))),
      ctx,
      onStage: (stage, data) => send('research-stage', { stage, data }),
    });
    if (!result.ok) return { ok: false, stage: result.stage, error: result.error, outDir: result.outDir };
    let brief = '';
    try { brief = require('fs').readFileSync(result.briefPath, 'utf8'); } catch { /* the file was just written */ }
    return { ok: true, ...result, brief };
  } catch (error) {
    return { ok: false, error: String(error && error.message || error) };
  } finally {
    briefRunning = false;
  }
});

ipcMain.handle('path:reveal', async (e, target) => {
  requireTrusted(e);
  try {
    const resolved = path.resolve(String(target || ''));
    if (!fs.existsSync(resolved)) return { ok: false, error: 'not found' };
    shell.showItemInFolder(resolved);
    return { ok: true };
  } catch (error) { return { ok: false, error: String(error && error.message || error) }; }
});

// The antislop rulebook Muse carries: what can be switched on, and the
// switch. The rules live in the system message of the running session, so
// they apply to every message from here on and survive a restart.
ipcMain.handle('antislop:skills', async (e) => {
  requireTrusted(e);
  const anti = require('../harness/antislop');
  return { ok: true, skills: anti.listSkills(), active: agent ? agent.antislopGroups : [] };
});
ipcMain.handle('antislop:apply', async (e, groups) => {
  requireTrusted(e);
  const anti = require('../harness/antislop');
  if (!agent) agent = await mkAgent({ projectDir: currentProjectDir });
  const chosen = Array.isArray(groups) ? groups : anti.resolveGroups(String(groups || ''));
  agent.setAntislop(chosen);
  await agent.persist();
  const guide = anti.guide(chosen);
  return { ok: true, groups: chosen, chars: guide.length, skills: anti.listSkills() };
});

// Skills: folders with a SKILL.md. /<name> turns one on for the session.
ipcMain.handle('skills:list', async (e) => {
  requireTrusted(e);
  try {
    const skills = require('../harness/skills').listSkills(currentProjectDir)
      .map(({ id, name, description, source, plugin }) => ({ id, name, description, source, plugin }));
    return { ok: true, skills, active: agent ? agent.skillIds : [] };
  } catch (err) { return { ok: false, error: String(err && err.message || err), skills: [], active: [] }; }
});
// Read the skill folders once in the background, so the first / is instant.
app.whenReady().then(() => setTimeout(() => { try { require('../harness/skills').listSkills(currentProjectDir); } catch {} }, 8000));
ipcMain.handle('skills:apply', async (e, ids) => {
  requireTrusted(e);
  if (agentBusy) return { ok: false, error: 'Finish the current task before changing skills.' };
  const skills = require('../harness/skills');
  const wanted = Array.isArray(ids) ? ids.map(String).slice(0, 12) : [];
  const found = skills.resolve(wanted, currentProjectDir);
  const missing = wanted.filter(id => !found.some(s => s.id === id.toLowerCase()));
  if (missing.length) return { ok: false, error: `No skill called ${missing.map(id => '/' + id).join(', ')}` };
  if (!agent) agent = await mkAgent({ projectDir: currentProjectDir });
  const active = agent.setSkills(found.map(s => s.id));
  await agent.persist();
  return { ok: true, active, chars: skills.guide(active, currentProjectDir).length };
});
ipcMain.handle('skills:open-folder', async (e) => {
  requireTrusted(e);
  try {
    const dir = require('../harness/skills').userSkillsDir();
    const err = await shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true, dir };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

ipcMain.handle('research:status', async (e) => {
  requireTrusted(e);
  const cfg = secureConfig();
  return {
    key_set: !!cfg.research.key_set,
    openalex_key_set: !!cfg.research.openalex_key_set,
    openalex_mailto: cfg.research.openalex_mailto || '',
    max_results: cfg.research.max_results || 6,
    include_arxiv: cfg.research.include_arxiv !== false,
  };
});

// Save the research keys. Secrets go straight into the encrypted vault; the
// only non-secret setting (the polite-pool mailto) is written to config.toml.
ipcMain.handle('research:save', async (e, patch = {}) => {
  requireTrusted(e);
  const credentials = require('../harness/credentials').vault(safeStorage, configDir());
  const saved = credentials.read();
  const next = { ...saved };
  if (typeof patch.semantic_scholar_api_key === 'string') {
    const value = patch.semantic_scholar_api_key.trim();
    if (value) next.research_s2 = value;
    else delete next.research_s2;
  }
  if (typeof patch.openalex_api_key === 'string') {
    const value = patch.openalex_api_key.trim();
    if (value) next.research_openalex = value;
    else delete next.research_openalex;
  }
  try { credentials.write(next); }
  catch (error) { return { ok: false, error: String(error && error.message || error) }; }
  const cfg = secureConfig();
  const section = { ...(cfg.research || {}) };
  if (typeof patch.openalex_mailto === 'string') section.openalex_mailto = patch.openalex_mailto.trim().slice(0, 120);
  if (typeof patch.max_results === 'number') section.max_results = Math.min(10, Math.max(1, Math.round(patch.max_results)));
  if (typeof patch.include_arxiv === 'boolean') section.include_arxiv = patch.include_arxiv;
  // Never write the secrets back into the config file.
  delete section.semantic_scholar_api_key;
  delete section.openalex_api_key;
  delete section.key_set;
  delete section.openalex_key_set;
  cfg.research = section;
  require('../harness/configWrite').writeSections(cfg, cfg._configFile || ensureConfigFile());
  return { ok: true, key_set: !!cfg.research.key_set, openalex_key_set: !!cfg.research.openalex_key_set, openalex_mailto: cfg.research.openalex_mailto || '' };
});

ipcMain.handle('settings:get', async (e) => {
  requireTrusted(e);
  const cfg = secureConfig();
  return {
    base_url: cfg.llm.base_url,
    model: cfg.llm.model,
    visible_models: require('./connection-settings.ts').visibleModels(cfg),
    api_key: '',      // renderer masks display; key lives in config
    has_key: !!apiKeyOf(cfg),
    api_key_env: cfg.llm.api_key_env,
    temperature: cfg.llm.temperature,
    max_tokens: cfg.llm.max_tokens,
    context_tokens: cfg.llm.context_tokens,
    is_claude: cfg.llm.provider === 'anthropic' || /^https:\/\/(?:[^/:@]+\.)?anthropic\.com(?:[:/]|$)/i.test(String(cfg.llm.base_url || '')),
    effort: cfg.llm.effort || 'high',
    claude_web: cfg.llm.claude_web !== false,
    claude_compaction: cfg.llm.claude_compaction !== false,
    claude_fallbacks: cfg.llm.claude_fallbacks !== false,
    claude_batch: cfg.llm.claude_batch === true,
    goal_task_budget: Number(cfg.llm.goal_task_budget) || 0,
    // embeddings: endpoint + model are user-visible; the key never leaves the vault
    embed_base_url: cfg.memory.embed_base_url || '',
    embed_model: cfg.memory.embed_model || '',
    embed_api_key: '',   // masked like api_key; presence signaled by embed_key_set
    embed_key_set: !!(cfg.memory.embed_api_key || cfg._embedKeyFromVault),
    embed_dims: cfg.memory.embed_dims,
    configFile: cfg._configFile || userConfigFile(),
  };
});

ipcMain.handle('settings:save', async (e, patch) => {
  try {
    requireTrusted(e);
    if (agentBusy) throw new Error('Agent busy');
    const { validateSettingsPatch, assertConnectionKeyOrigins, embeddingSettingsChanged, visibleModels, applyChatSettings } = require('./connection-settings.ts');
    const p = validateSettingsPatch(patch);
    const cfg = secureConfig();
    assertConnectionKeyOrigins(cfg, p);
    if (p.base_url?.trim() && p.base_url.trim().replace(/\/+$/, '') !== String(cfg.llm.base_url).replace(/\/+$/, '') && p.visible_models === undefined) {
      throw new Error('Select visible models explicitly when changing the model endpoint');
    }
    const keyPatch = {};
    if (typeof p.base_url === 'string' && p.base_url.trim()) cfg.llm.base_url = p.base_url.trim();
    if (typeof p.model === 'string' && p.model.trim()) cfg.llm.model = p.model.trim();
    cfg.llm.visible_models = p.visible_models === undefined ? visibleModels(cfg) : p.visible_models;
    if (typeof p.api_key === 'string' && p.api_key.trim()) {
      keyPatch.llm = p.api_key.trim();
      keyPatch.llm_origin = originOf(cfg.llm.base_url) || '';
      cfg.llm.api_key = p.api_key.trim();
      cfg.llm.key_origin = originOf(cfg.llm.base_url) || '';
    }
    if (typeof p.temperature === 'number') cfg.llm.temperature = p.temperature;
    if (typeof p.max_tokens === 'number') cfg.llm.max_tokens = p.max_tokens;
    if (typeof p.context_tokens === 'number') cfg.llm.context_tokens = p.context_tokens;
    if (typeof p.effort === 'string') cfg.llm.effort = p.effort;
    for (const key of ['claude_web', 'claude_compaction', 'claude_fallbacks', 'claude_batch']) {
      if (typeof p[key] === 'boolean') cfg.llm[key] = p[key];
    }
    if (typeof p.goal_task_budget === 'number') cfg.llm.goal_task_budget = p.goal_task_budget;
    // embeddings (optional overrides; '' clears back to chat-endpoint fallback)
    if (typeof p.embed_base_url === 'string') cfg.memory.embed_base_url = p.embed_base_url.trim();
    if (typeof p.embed_model === 'string' && p.embed_model.trim()) cfg.memory.embed_model = p.embed_model.trim();
    if (typeof p.embed_local_model === 'string') cfg.memory.embed_local_model = p.embed_local_model;
    if (typeof p.embed_api_key === 'string' && p.embed_api_key.trim()) {
      keyPatch.embed = p.embed_api_key.trim();
      cfg.memory.embed_api_key = p.embed_api_key.trim();
    }
    const rebuildMemory = !!agent && (agent.memory
      ? embeddingSettingsChanged(agent.memory, cfg)
      : !!cfg.memory.enabled);
    const { writeSections } = require('../harness/configWrite');
    const credentialVault = Object.keys(keyPatch).length
      ? require('../harness/credentials').vault(safeStorage, configDir()) : null;
    const previousCredentials = credentialVault ? credentialVault.read() : null;
    if (credentialVault) credentialVault.write({ ...previousCredentials, ...keyPatch });
    try { writeSections(cfg, cfg._configFile || ensureConfigFile()); }
    catch (error) {
      if (credentialVault) {
        try { credentialVault.write(previousCredentials); }
        catch { throw new Error('Settings write failed and saved credentials could not be restored; retry saving the connection'); }
      }
      throw error;
    }
    if (!rebuildMemory) {
      // A connection save is not a session boundary. Chat-only updates retain
      // the exact agent, memory store, approval grants and extraction window.
      applyChatSettings(agent, cfg);
      return { ok: true, base_url: cfg.llm.base_url, model: cfg.llm.model, visible_models: cfg.llm.visible_models, has_key: !!apiKeyOf(cfg), embed_model: cfg.memory.embed_model || '', embed_base_url: cfg.memory.embed_base_url || '', memory_reinitialized: false };
    }
    // rebuild agent with new config; preserve session, history AND taint so a
    // rebuild can't silently launder tainted state
    const keepId = agent ? agent.sessionId : null;
    const keepHist = agent ? agent.history : null;
    const keepTaint = agent ? agent.tainted : false;
    const keepMemTurn = agent ? agent.lastMemoryTurnId : null;
    const keepSentinel = agent ? agent.sentinel : null;
    const keepNetPolicy = agent ? agent.netPolicy : null;
    setBusyState(true);
    try {
      if (agent) agent.endSessionExtract().catch(() => {});
      if (agent && agent.memory) await agent.memory.close();
      agent = await mkAgent({ projectDir: currentProjectDir, skipMemory: false, history: keepHist && keepHist.length ? keepHist : undefined, sessionId: keepId, tainted: keepTaint, memoryTurnId: keepMemTurn });
      if (keepSentinel) agent.sentinel = keepSentinel;
      if (keepNetPolicy) agent.netPolicy = keepNetPolicy;
    } finally { setBusyState(false); }
    return { ok: true, base_url: cfg.llm.base_url, model: cfg.llm.model, visible_models: cfg.llm.visible_models, has_key: !!apiKeyOf(cfg), embed_model: cfg.memory.embed_model || '', embed_base_url: cfg.memory.embed_base_url || '', memory_reinitialized: !!agent.memory };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
});

ipcMain.handle('model:select', async (e, requestedModel) => {
  try {
    requireTrusted(e);
    if (agentBusy || pendingApprovals.size) throw new Error('Agent busy; wait for the current turn or approval');
    const { modelId, visibleModels, applyChatSettings } = require('./connection-settings.ts');
    const model = modelId(requestedModel);
    const cfg = secureConfig();
    const allowed = visibleModels(cfg);
    if (!allowed.includes(model)) throw new Error('Choose a model from your visible models in Connection settings');
    cfg.llm.model = model;
    cfg.llm.visible_models = allowed;
    require('../harness/configWrite').writeSections(cfg, cfg._configFile || ensureConfigFile());
    applyChatSettings(agent, cfg);
    return { ok: true, model, visible_models: allowed };
  } catch (error) { return { ok: false, error: String(error && error.message || error) }; }
});

ipcMain.handle('settings:fetchModels', async (e, { base_url, api_key } = {}) => {
  try {
    requireTrusted(e);
    const cfg = secureConfig();
    const url = (base_url && String(base_url).trim()) || cfg.llm.base_url;
    const savedOrigin = (cfg.llm.key_origin || '').toLowerCase();
    const here = originOf(url) || '';
    const originChanged = savedOrigin && here && here !== savedOrigin;
    // Origin-bound credentials: the saved key only travels to the endpoint it
    // was saved for. On a different origin the caller must supply the key.
    const key = api_key || (originChanged ? '' : apiKeyOf(cfg) || '');
    const ids = await fetchModels(url, key, {
      expectedOrigin: savedOrigin || here,
      keyIsExplicit: !!api_key,
    });
    // A free service lists far more than it serves free, or than can chat:
    // keep what works and suggest a model so a new user can start right away.
    const free = require('../harness/free-providers').providerFor(url);
    if (free) {
      const { models, preferred } = require('../harness/free-providers').pickModels(free, ids);
      return { ok: true, models, preferred, provider: free.label, origin_changed: !!originChanged && !api_key ? true : undefined };
    }
    return { ok: true, models: ids, origin_changed: !!originChanged && !api_key ? true : undefined };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

// ---- memory surface (renderer: grade, status, delete) ----

ipcMain.handle('memory:status', async (e) => {
  requireTrusted(e);
  const cfg = loadConfig();
  if (!cfg.memory || !cfg.memory.enabled) return { enabled: false };
  if (!agent) { try { agent=await mkAgent({ projectDir: currentProjectDir }); } catch(e) { memoryError=e.message; } }
  if (!agent || !agent.memory) return { enabled: true, ready: false, error: memoryError };
  const h = agent.memory.healthMetrics();
  return {
    enabled: true, ready: !!agent.memory.projectId,
    project_id: agent.memory.projectId,
    task_id: agent.memory.taskId,
    evidence_version: agent.memory.evidenceVersion,
    flags: agent.memory.flags,
    last_turn_id: agent.lastMemoryTurnId || null,
    health: h,
    error: agent.memory.lastError || (!agent.memory.projectId ? 'MEMORY_SCOPE_REQUIRED: select a project folder or an explicit personal scope' : null),
    scopes: agent.memory.scopes(),
  };
});

// Re-embed every stored memory whose model/dimension pin no longer matches
// the current embedding setup (a key change, a new embedding model, a new
// dimension). Without this, old rows stay invisible to recall after a swap:
// the pin check refuses them instead of silently mixing vector spaces.
ipcMain.handle('memory:reindex', async (e) => {
  requireTrusted(e);
  const cfg = loadConfig();
  if (!cfg.memory || !cfg.memory.enabled) return { ok: false, error: 'memory is disabled' };
  if (!agent) { try { agent = await mkAgent({ projectDir: currentProjectDir }); } catch (error) { memoryError = error.message; } }
  if (!agent || !agent.memory) return { ok: false, error: memoryError || 'memory is not ready' };
  try {
    const result = await agent.memory.reindexPins();
    return { ok: true, ...result };
  } catch (error) {
    return { ok: false, error: String(error && error.message || error) };
  }
});

ipcMain.handle('memory:list', async (e) => {
  requireTrusted(e);
  if (!agent || !agent.memory) return { ok: false, error: 'memory disabled' };
  try {
    const rows = agent.memory.listMemories()
      .map(m => ({
        id: m.id, type: m.type, provenance: m.provenance, trust_tier: m.trust_tier,
        status: m.status, injection_risk: m.injection_risk,
        created_at: m.created_at, last_used: m.last_used || null, text: String(m.text || '').slice(0, 4000),
      }));
    return { ok: true, memories: rows };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
});

// Memory models that run on this computer: which exist, which is installed,
// which serves memory now, and a verified download for the optional one.
ipcMain.handle('memory:local-models', (e) => {
  requireTrusted(e);
  const localEmbed = require('../memory/adapters/local-embed');
  const cfg = loadConfig();
  return {
    ok: true,
    models: localEmbed.listModels(),
    selected: localEmbed.selectedModel(cfg.memory || {}),
    active: agent && agent.memory && agent.memory.emb.local ? agent.memory.emb.model : null,
    remote: !localEmbed.usesLocal(cfg.memory || {}),
  };
});
let localModelDownload = null;
ipcMain.handle('memory:local-model:download', async (e, id) => {
  requireTrusted(e);
  if (localModelDownload) return { ok: false, error: 'A memory model is already downloading' };
  const localEmbed = require('../memory/adapters/local-embed');
  const ac = new AbortController();
  localModelDownload = ac;
  let last = 0;
  try {
    await localEmbed.downloadModel(String(id || ''), {
      signal: ac.signal,
      onProgress: (done, total) => {
        const now = Date.now();
        if (now - last < 250 && done < total) return;
        last = now;
        send('local-model-progress', { id, done, total });
      },
    });
    return { ok: true, id };
  } catch (err) {
    return { ok: false, error: ac.signal.aborted ? 'Download cancelled' : String(err && err.message || err) };
  } finally { localModelDownload = null; }
});
ipcMain.handle('memory:local-model:cancel', (e) => {
  requireTrusted(e);
  if (localModelDownload) localModelDownload.abort();
  return { ok: true };
});

ipcMain.handle('memory:edit', async (e, { id, text } = {}) => {
  requireTrusted(e);
  if (!agent || !agent.memory) return { ok: false, error: 'memory disabled' };
  if (agentBusy) return { ok: false, error: 'Wait for the current answer to finish before editing memory.' };
  try { return await agent.memory.editMemory(String(id || ''), String(text || '')); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

ipcMain.handle('memory:explain', async (e) => {
  requireTrusted(e);
  if (!agent || !agent.memory) return { ok: false, error: 'memory disabled' };
  try { return agent.memory.explainTurn(agent.lastMemoryTurnId || agent.memory.latestRecallTurnId()); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

ipcMain.handle('memory:delete', async (e, id) => {
  requireTrusted(e);
  if (!agent || !agent.memory) return { ok: false, error: 'memory disabled' };
  return agent.memory.deleteMemory(String(id), 'user-requested');
});

ipcMain.handle('memory:quarantine-review', async (e, { id, verdict }) => {
  requireTrusted(e);
  if (!agent || !agent.memory) return { ok: false, error: 'memory disabled' };
  // spec §7: quarantined rows resolve only through explicit user review
  if (verdict === 'safe') {
    try { return {ok:true,...await agent.memory.review(String(id))}; }
    catch(e) { return {ok:false,error:e.message}; }
  }
  return agent.memory.deleteMemory(String(id), 'quarantine-rejected');
});

ipcMain.handle('memory:scope', async (e, {strategy,project_id} = {}) => {
  try {
    requireTrusted(e);
    if(agentBusy)throw new Error('Agent busy');
    if(!['auto','manual','_default'].includes(strategy))throw new Error('Invalid scope strategy');
    if(strategy!=='auto' && (typeof project_id!=='string' || !project_id.trim()))throw new Error('Explicit project ID required');
    const cfg=secureConfig();
    cfg.memory.project_id_strategy=strategy;cfg.memory.project_id=project_id && project_id.trim() || '';
    require('../harness/configWrite').writeSections(cfg,cfg._configFile);
    if (!agent) agent = await mkAgent({ projectDir: currentProjectDir });
    if (agent && agent.memory) {
      // Flush the old window while its scope is still selected. extractSession
      // captures that scope synchronously before its first provider await.
      agent.endSessionExtract().catch(() => {});
      const result = agent.memory.setScope(strategy, cfg.memory.project_id, currentProjectDir);
      if (result.changed) { agent._sourceEvents = []; agent.lastMemoryTurnId = null; }
    }
    if(!agent.memory)throw new Error(memoryError);
    return {ok:true};
  } catch(err) {return {ok:false,error:String(err && err.message || err)};}
});

ipcMain.handle('memory:flags', async (e, patch) => {
  requireTrusted(e);
  if (!agent || !agent.memory) return { ok: false, error: 'memory disabled' };
  if (Object.values(patch || {}).some(v => v === false)) return { ok: false, error: 'adaptive memory features are always on' };
  try { return agent.memory.setFlags(patch || {}); }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});

ipcMain.handle('memory:deleted', async (e) => {
  requireTrusted(e);
  if (!agent || !agent.memory) return { ok: false, error: 'memory disabled' };
  try { return { ok: true, deletions: agent.memory.listDeleted() }; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});

ipcMain.handle('memory:export', async (e) => {
  requireTrusted(e);
  if (!agent || !agent.memory) return { ok: false, error: 'memory disabled' };
  try {
    const os = require('os');
    const file = path.join(configDir(), 'memory', `export-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
    const r = agent.memory.exportJsonl(file);
    return { ok: true, ...r };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});

ipcMain.handle('memory:extract-now', async (e) => {
  requireTrusted(e);
  if (agentBusy || !agent || !agent.memory) return { ok: false, error: 'memory disabled or agent busy' };
  try { return { ok: true, ...(await agent.endSessionExtract()) }; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});

const design = require('../harness/design.ts');
async function getDesignStatus(projectDir) {
  startPreviewWatcher(currentProjectDir);   // lazy: attach wherever the project lives
  let running = webPreviewService.status();
  if (running.running && (!projectDir || path.resolve(running.projectDir || '') !== path.resolve(projectDir))) {
    await webPreviewService.stop();
    running = webPreviewService.status();
  }
  if (running.projectDir && (!projectDir || path.resolve(running.projectDir) !== path.resolve(projectDir))) {
    running = { running: false, status: 'stopped', projectDir: null, url: null, script: null, packageManager: null, command: null, logs: '', error: null, startedAt: null };
  }
  const detectedWebsite = webPreviewService.inspect(projectDir);
  const website = webPreviewModule.mergePreviewStatus(detectedWebsite, running);
  const status = design.designStatus(projectDir);
  const preview = website.running && website.url
    ? { url: website.url, version: `${website.startedAt || Date.now()}-${previewTouch}`, title: path.basename(projectDir), entry: '' }
    : designPreviewInfo(projectDir, status.artifact);
  return { ok: true, ...status, preview, webPreview: website, projectBaseDir: projectDir || path.join(app.getPath('documents'), 'Muse Designs') };
}
function designPreviewInfo(projectDir, artifact) {
  if (!projectDir || !artifact || typeof artifact.entry !== 'string' || /[\\]|\.\.|^\/|:|\0/.test(artifact.entry)) return null;
  try {
    const root = path.resolve(projectDir);
    const target = path.resolve(root, artifact.entry);
    if (!target.startsWith(root + path.sep)) return null;
    const stat = fs.statSync(target);
    if (!stat.isFile()) return null;
    const previewPath = artifact.entry.split('/').map(encodeURIComponent).join('/');
    return { url: `muse-preview://artifact/${previewPath}`, fileUrl: pathToFileURL(target).href, version: `${root}-${design.projectRevision(root)}`, title: artifact.title || artifact.entry, entry: artifact.entry };
  } catch { return null; }
}
ipcMain.handle('design:status', async (e) => {
  requireTrusted(e);
  try { return await getDesignStatus(currentProjectDir); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:files:list', (e) => {
  requireTrusted(e);
  try { return { ok: true, ...design.listProjectFiles(currentProjectDir) }; }
  catch (err) { return { ok: false, error: String(err && err.message || err), files: [] }; }
});
ipcMain.handle('design:files:read', (e, relativePath) => {
  requireTrusted(e);
  try { return { ok: true, ...design.readProjectFile(currentProjectDir, relativePath) }; }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:registry:list', (e, kind) => {
  requireTrusted(e);
  try { return { ok: true, kind, entries: design.listRegistry(currentProjectDir, String(kind || '')) }; }
  catch (err) { return { ok: false, error: String(err && err.message || err), entries: [] }; }
});
ipcMain.handle('design:registry:read', (e, request) => {
  requireTrusted(e);
  const args = request && typeof request === 'object' ? request : {};
  try { return { ok: true, ...design.readRegistryFile(currentProjectDir, String(args.kind || ''), String(args.id || ''), args.file ? String(args.file) : '') }; }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:template:apply', (e, { id, force }) => {
  requireTrusted(e);
  if (agentBusy) return { ok: false, error: 'Agent busy' };
  if (!currentProjectDir) return { ok: false, error: 'Choose a design project first.' };
  try {
    const result = design.applyTemplate(currentProjectDir, String(id || ''), { force: !!force });
    send('project-changed');
    return { ok: true, ...result };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:registry:user-dir', (e) => {
  requireTrusted(e);
  try { return { ok: true, dir: design.ensureUserDesignRoot() }; }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:workspace-mode', async (e, open) => {
  requireTrusted(e);
  if (!mainWindow) return { ok: false, error: 'Muse window is unavailable.' };
  try {
    designWorkspaceOpen = !!open;
    if (designSiteView) designSiteView.setVisible(designWorkspaceOpen);
    return { ok: true, maximized: mainWindow.isMaximized() };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:save', async (e, patch) => {
  requireTrusted(e);
  if (!currentProjectDir || !patch || typeof patch !== 'object') return { ok: false, error: 'No design project selected.' };
  try {
    design.saveDesignProject(currentProjectDir, patch);
    // Keep a live session honest about the design knowledge it just changed.
    if (agent) agent.replaceDesignContext(design.designContext(currentProjectDir)?.text || '');
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:choose-project', async (e) => {
  requireTrusted(e);
  if (agentBusy) return { ok: false, error: 'Agent busy' };
  const choice = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose an existing design folder',
    defaultPath: currentProjectDir || path.join(app.getPath('documents'), 'Muse Designs'),
    properties: ['openDirectory'],
  });
  if (agentBusy) return { ok: false, error: 'Agent busy' };
  if (choice.canceled || !choice.filePaths[0]) return { ok: true, canceled: true };
  try {
    const root = path.resolve(choice.filePaths[0]);
    await stopPreviewForProjectChange(root);
    design.ensureDesignProject(root);
    currentProjectDir = root;
    if (currentProjectId) projectStore.setFolder(currentProjectId, root);
    if (agent) { agent.setProjectScope(root); agent.replaceDesignContext(design.designContext(root)?.text || ''); }
    send('project-changed');
    return await getDesignStatus(root);
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:create-project', async (e, { name, dir }) => {
  requireTrusted(e);
  if (agentBusy) return { ok: false, error: 'Agent busy' };
  try {
    const projectName = String(name || '').trim();
    const folderName = projectName.replace(/[^\w-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
    if (!projectName || !folderName) throw Error('Enter a valid project name.');
    const baseDir = currentProjectDir || path.join(app.getPath('documents'), 'Muse Designs');
    const root = dir && path.isAbsolute(dir) ? path.resolve(dir) : path.join(baseDir, folderName);
    if ([path.join(root, '.od', 'project.json'), path.join(root, 'DESIGN.md'), path.join(root, 'SKILL.md')].some(file => fs.existsSync(file))) throw Error('Design files already exist at that location. Choose a different name.');
    await stopPreviewForProjectChange(root);
    design.createDesignProject(root, name);
    currentProjectDir = root;
    if (currentProjectId) projectStore.setFolder(currentProjectId, root);
    if (agent) { agent.setProjectScope(root); agent.replaceDesignContext(design.designContext(root)?.text || ''); }
    send('project-changed');
    return { ok: true, root };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:open-preview', async (e) => {
  requireTrusted(e);
  if (!currentProjectDir) return { ok: false, error: 'No project selected.' };
  try {
    const website = webPreviewService.status();
    if (website.running && path.resolve(website.projectDir || '') === path.resolve(currentProjectDir)) {
      await shell.openExternal(website.url);
      return { ok: true };
    }
    const status = design.designStatus(currentProjectDir);
    const preview = designPreviewInfo(currentProjectDir, status.artifact);
    if (!preview) return { ok: false, error: 'No valid artifact entry is ready to preview.' };
    await shell.openExternal(preview.fileUrl);
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:web-preview:start', async (e, relativeDir) => {
  requireTrusted(e);
  if (!currentProjectDir) return { ok: false, error: 'Choose a project folder first.' };
  if (agentBusy) return { ok: false, error: 'Wait for the current task to finish before starting the website.' };
  const detected = webPreviewService.inspect(currentProjectDir);
  const selectedApp = (detected.apps || []).find(app => app.relativeDir === (relativeDir || detected.relativeDir));
  if (!detected.available || !selectedApp) return { ok: false, error: detected.reason || 'No runnable web script was found.' };
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Run this project website?',
    message: `Muse will run “${selectedApp.command || `${selectedApp.packageManager} run ${selectedApp.script}`}” from ${selectedApp.relativeDir === '.' ? 'the selected project folder' : selectedApp.relativeDir}.`,
    detail: `${currentProjectDir}\n\nProject scripts run with your account and can access files and the network. Muse supplies local HOST and PORT settings where the framework supports them. Continue only if you trust this folder.`,
    buttons: ['Cancel', 'Run preview'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (confirmation.response !== 1) return { ok: true, canceled: true };
  try {
    const result = await webPreviewService.start(currentProjectDir, selectedApp.relativeDir);
    if (!result.ok) return { ...result, webPreview: webPreviewService.status() };
    return await getDesignStatus(currentProjectDir);
  } catch (err) { return { ok: false, error: String(err && err.message || err), webPreview: webPreviewService.status() }; }
});
ipcMain.handle('design:web-preview:stop', async (e) => {
  requireTrusted(e);
  try {
    await webPreviewService.stop();
    return await getDesignStatus(currentProjectDir);
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:site:open-url', async (e, rawUrl) => {
  requireTrusted(e);
  try { return await showDesignSiteView(rawUrl, null); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:site:choose-folder', async (e) => {
  requireTrusted(e);
  const choice = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a static website folder',
    defaultPath: currentProjectDir || app.getPath('documents'),
    properties: ['openDirectory'],
  });
  if (choice.canceled || !choice.filePaths[0]) return { ok: true, canceled: true };
  try { return await showDesignSiteView('', choice.filePaths[0]); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:site:choose-html', async (e) => {
  requireTrusted(e);
  const choice = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose an HTML website file',
    defaultPath: currentProjectDir || app.getPath('documents'),
    properties: ['openFile'],
    filters: [{ name: 'Website files', extensions: ['html', 'htm'] }],
  });
  if (choice.canceled || !choice.filePaths[0]) return { ok: true, canceled: true };
  try { return await showDesignSiteView('', choice.filePaths[0]); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:site:bounds', (e, rect) => {
  requireTrusted(e);
  if (!designSiteView || !designWorkspaceOpen || !rect || typeof rect !== 'object') return { ok: true, hidden: true };
  const { x, y, width, height } = rect;
  if (![x, y, width, height].every(Number.isFinite) || width < 1 || height < 1) { hideDesignSiteView(); return { ok: true, hidden: true }; }
  designSiteView.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
  designSiteView.setVisible(true);
  return { ok: true };
});
// Who is at the keyboard: the first part of the OS account name, used for the
// greeting on the empty screen. Local only, never sent anywhere.
ipcMain.handle('app:who', (e) => {
  requireTrusted(e);
  try {
    const raw = String(os.userInfo().username || '').split(/[\\. _-]/)[0] || '';
    const name = raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : '';
    return { ok: true, name };
  } catch { return { ok: true, name: '' }; }
});
// Window level commands, so the menu bar can drive the real window.
ipcMain.handle('window:reload', (e) => {
  requireTrusted(e);
  try { mainWindow?.reload(); return { ok: true }; } catch { return { ok: false }; }
});
ipcMain.handle('window:devtools', (e) => {
  requireTrusted(e);
  try { mainWindow?.webContents.toggleDevTools(); return { ok: true }; } catch { return { ok: false }; }
});
ipcMain.handle('window:zoom', (e, dir) => {
  requireTrusted(e);
  try {
    const wc = mainWindow?.webContents;
    if (!wc) return { ok: false };
    const current = wc.getZoomLevel();
    const next = dir === 'in' ? current + 0.5 : dir === 'out' ? Math.max(-5, current - 0.5) : 0;
    wc.setZoomLevel(next);
    return { ok: true, level: next };
  } catch { return { ok: false }; }
});
// Appearance preference (theme). Lives beside the config as a tiny JSON file:
// the renderer never touches web storage (privacy invariant pinned by tests).
ipcMain.handle('appearance:get', (e) => {
  requireTrusted(e);
  try {
    const data = JSON.parse(fs.readFileSync(path.join(configDir(), 'appearance.json'), 'utf8'));
    return {
      ok: true,
      theme: typeof data.theme === 'string' ? data.theme : 'instrument',
      density: data.density === 'dense' ? 'dense' : 'comfortable',
    };
  } catch { return { ok: true, theme: 'instrument', density: 'comfortable' }; }
});
// ---- personal memory: what the user wrote about themselves (Settings → You) ----
// Only the user adds to it: the two fields, the detail choice, and facts they
// ask Muse to remember in chat. It applies in every chat, folder or not.
const personalResult = (fn) => { try { return { ok: true, ...fn() }; } catch (err) { return { ok: false, error: String(err && err.message || err) }; } };
ipcMain.handle('personal:get', (e) => { requireTrusted(e); return personalResult(() => ({ personal: require('../harness/personal').read() })); });
ipcMain.handle('personal:update', (e, patch = {}) => {
  requireTrusted(e);
  return personalResult(() => ({ personal: require('../harness/personal').update({ about: patch.about, respond: patch.respond, detail: patch.detail }) }));
});
ipcMain.handle('personal:add', (e, text) => {
  requireTrusted(e);
  return personalResult(() => { const r = require('../harness/personal').add(String(text || '')); return { personal: r.data, fact: r.fact, duplicate: r.duplicate, replaced: r.replaced || [] }; });
});
ipcMain.handle('personal:remove', (e, id) => { requireTrusted(e); return personalResult(() => ({ personal: require('../harness/personal').remove(String(id || '')) })); });
// Lessons from mistakes (lessons.js): listed and deleted in Settings → You.
ipcMain.handle('lessons:list', (e) => { requireTrusted(e); return personalResult(() => ({ lessons: require('../harness/lessons').list() })); });
ipcMain.handle('lessons:remove', (e, id) => { requireTrusted(e); return personalResult(() => { const l = require('../harness/lessons'); l.remove(String(id || '')); return { lessons: l.list() }; }); });
ipcMain.handle('personal:forget', (e, query) => {
  requireTrusted(e);
  return personalResult(() => { const r = require('../harness/personal').forget(String(query || '')); return { personal: r.data, removed: r.removed }; });
});
// Which side panels are hidden, kept like the appearance: in the profile, not web storage.
const layoutFile = () => path.join(configDir(), 'layout.json');
ipcMain.handle('layout:get', (e) => {
  requireTrusted(e);
  try {
    const data = JSON.parse(fs.readFileSync(layoutFile(), 'utf8'));
    return { ok: true, leftHidden: data.leftHidden === true, rightHidden: typeof data.rightHidden === 'boolean' ? data.rightHidden : null, advanced: data.advanced === true };
  } catch { return { ok: true, leftHidden: false, rightHidden: null, advanced: false }; }
});
ipcMain.handle('layout:set', (e, patch = {}) => {
  requireTrusted(e);
  try {
    let data = {};
    try { data = JSON.parse(fs.readFileSync(layoutFile(), 'utf8')) || {}; } catch {}
    if (typeof patch.leftHidden === 'boolean') data.leftHidden = patch.leftHidden;
    if (typeof patch.rightHidden === 'boolean') data.rightHidden = patch.rightHidden;
    if (typeof patch.advanced === 'boolean') data.advanced = patch.advanced;
    fs.mkdirSync(configDir(), { recursive: true });
    fs.writeFileSync(layoutFile(), JSON.stringify({ leftHidden: !!data.leftHidden, ...(typeof data.rightHidden === 'boolean' ? { rightHidden: data.rightHidden } : {}), advanced: !!data.advanced }));
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('appearance:set', (e, theme, density) => {
  requireTrusted(e);
  try {
    writeAppearance({ theme: String(theme || 'instrument'), density: density === 'dense' ? 'dense' : 'comfortable' });
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
// Wallpaper: the person's own picture behind the panes. The file is copied
// into the config folder, so moving or deleting the original changes nothing.
const WALLPAPER_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const WALLPAPER_MAX_BYTES = 20 * 1024 * 1024;
function readAppearance() {
  try { const data = JSON.parse(fs.readFileSync(path.join(configDir(), 'appearance.json'), 'utf8')); return data && typeof data === 'object' ? data : {}; }
  catch { return {}; }
}
function writeAppearance(patch) {
  const next = { ...readAppearance(), ...patch };
  fs.writeFileSync(path.join(configDir(), 'appearance.json'), JSON.stringify(next));
  return next;
}
const wallpaperDir = () => path.join(configDir(), 'wallpaper');
const wallpaperStrength = (value) => { const n = Math.round(Number(value)); return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 50; };
// The file's first bytes must match its extension; a renamed file is refused.
function wallpaperKind(buf, ext) {
  if (ext === '.png') return buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47;
  if (ext === '.jpg' || ext === '.jpeg') return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (ext === '.webp') return buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  return false;
}
function wallpaperPayload() {
  const saved = readAppearance().wallpaper;
  if (!saved || typeof saved.file !== 'string') return { ok: true, wallpaper: null };
  const file = path.join(wallpaperDir(), path.basename(saved.file));
  const type = WALLPAPER_TYPES[path.extname(file).toLowerCase()];
  if (!type) return { ok: true, wallpaper: null };
  let buf;
  try { buf = fs.readFileSync(file); } catch { return { ok: true, wallpaper: null, missing: true }; }
  return { ok: true, wallpaper: { dataUrl: `data:${type};base64,${buf.toString('base64')}`, name: String(saved.name || ''), strength: wallpaperStrength(saved.strength) } };
}
function clearWallpaperFiles() {
  try { for (const f of fs.readdirSync(wallpaperDir())) fs.rmSync(path.join(wallpaperDir(), f), { force: true }); } catch { /* nothing saved yet */ }
}
ipcMain.handle('wallpaper:get', (e) => { requireTrusted(e); try { return wallpaperPayload(); } catch (err) { return { ok: false, error: String(err && err.message || err) }; } });
ipcMain.handle('wallpaper:choose', async (e) => {
  requireTrusted(e);
  try {
    const pick = await dialog.showOpenDialog(mainWindow, { title: 'Choose a wallpaper', properties: ['openFile'],
      filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
    if (pick.canceled || !pick.filePaths || !pick.filePaths[0]) return { ok: false, cancelled: true };
    const source = pick.filePaths[0];
    const ext = path.extname(source).toLowerCase();
    if (!WALLPAPER_TYPES[ext]) return { ok: false, error: 'Choose a PNG, JPG or WebP picture.' };
    const stat = fs.statSync(source);
    if (stat.size > WALLPAPER_MAX_BYTES) return { ok: false, error: `That picture is ${Math.ceil(stat.size / 1048576)} MB; the limit is 20 MB.` };
    const buf = fs.readFileSync(source);
    if (!wallpaperKind(buf, ext)) return { ok: false, error: 'That file is not the picture its name says it is.' };
    clearWallpaperFiles();
    fs.mkdirSync(wallpaperDir(), { recursive: true });
    const file = `wallpaper-${Date.now()}${ext}`;
    fs.writeFileSync(path.join(wallpaperDir(), file), buf);
    const previous = readAppearance().wallpaper;
    writeAppearance({ wallpaper: { file, name: path.basename(source), strength: wallpaperStrength(previous && previous.strength) } });
    return wallpaperPayload();
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('wallpaper:clear', (e) => {
  requireTrusted(e);
  try { clearWallpaperFiles(); writeAppearance({ wallpaper: null }); return { ok: true, wallpaper: null }; }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('wallpaper:strength', (e, value) => {
  requireTrusted(e);
  try {
    const saved = readAppearance().wallpaper;
    if (!saved) return { ok: false, error: 'No wallpaper is set.' };
    writeAppearance({ wallpaper: { ...saved, strength: wallpaperStrength(value) } });
    return { ok: true, strength: wallpaperStrength(value) };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
// Capture the canvas as a PNG the user saves anywhere: the artboard region of
// the main window, or the live site view's own contents when one is overlaid.
ipcMain.handle('design:capture', async (e, rect) => {
  requireTrusted(e);
  try {
    const fs = require('fs');
    let image = null;
    if (designSiteView && rect && rect.site) image = await designSiteView.webContents.capturePage();
    else if (mainWindow && rect && Number(rect.width) > 0 && Number(rect.height) > 0) {
      image = await mainWindow.webContents.capturePage({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) });
    }
    if (!image || image.isEmpty()) return { ok: false, error: 'Nothing to capture on the canvas.' };
    const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
    const choice = await dialog.showSaveDialog(mainWindow, {
      title: 'Save canvas screenshot', defaultPath: `muse-canvas-${stamp}.png`,
      filters: [{ name: 'PNG image', extensions: ['png'] }],
    });
    if (choice.canceled || !choice.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(choice.filePath, image.toPNG());
    return { ok: true, path: choice.filePath };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('design:site:close', (e) => {
  requireTrusted(e);
  hideDesignSiteView();
  designSiteUrl = null;
  designSiteRoot = null;
  designSiteEntry = null;
  try {
    if (designSiteView && mainWindow) mainWindow.contentView.removeChildView(designSiteView);
    if (designSiteView && !designSiteView.webContents.isDestroyed()) designSiteView.webContents.close();
  } catch {}
  designSiteView = null;
  return { ok: true };
});
ipcMain.handle('design:site:package', async (e, request = {}) => {
  requireTrusted(e);
  try {
    const name = String(request?.name || '').trim();
    let source = null;
    if (request?.local === true && designSiteRoot) source = { type: 'local', root: designSiteRoot, entry: designSiteEntry || 'index.html' };
    else if (typeof request?.url === 'string' && request.url.trim()) source = { type: 'remote', url: request.url.trim() };
    else if (designSiteRoot) source = { type: 'local', root: designSiteRoot, entry: designSiteEntry || 'index.html' };
    else if (designSiteUrl) source = { type: 'remote', url: designSiteUrl };
    else if (currentProjectDir) {
      const artifact = design.designStatus(currentProjectDir).artifact;
      if (artifact?.entry) source = { type: 'local', root: currentProjectDir, entry: artifact.entry };
    }
    if (!source) throw Error('Enter a website URL, choose a local site folder, or select a project with an HTML artifact first.');
    let outputRoot = path.join(path.dirname(process.execPath), 'WebApps');
    try { await fs.promises.mkdir(outputRoot, { recursive: true }); await fs.promises.access(outputRoot, fs.constants.W_OK); }
    catch { outputRoot = path.join(app.getPath('documents'), 'Muse Apps'); }
    const { createSiteApp } = require('./site-app-packager.js');
    return await createSiteApp({ name, outputRoot, runtimeExe: process.execPath, source });
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
