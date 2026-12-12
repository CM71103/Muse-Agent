'use strict';
// In-app updates for the installed (NSIS) copy, fed by GitHub Releases.
// electron-updater reads latest.yml from the newest release, downloads the
// installer (only changed blocks when a blockmap exists), checks its sha512,
// and runs it over the current install on restart. The old version is
// replaced, never left behind.
//
// The portable exe cannot replace itself while it runs, so it keeps the
// notify-only path: it links to the release page instead.

const CHECK_MS = 6 * 60 * 60 * 1000;

// beforeInstall lets the caller allow a real quit: closing the window only
// hides it to the tray, which would leave the installer waiting on this app.
function createAppUpdate({ app, send, beforeInstall = () => {}, log = () => {} }) {
  const portable = !!process.env.PORTABLE_EXECUTABLE_FILE;
  const installed = app.isPackaged && process.platform === 'win32' && !portable;
  let state = { status: 'idle', current: app.getVersion(), latest: '', percent: 0, mode: installed ? 'install' : 'download-page', url: '' };
  let updater = null;
  let downloading = null;

  const publish = (patch) => {
    state = { ...state, ...patch };
    send('app-update', state);
    return state;
  };

  function auto() {
    if (updater) return updater;
    ({ autoUpdater: updater } = require('electron-updater'));
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = true;   // a finished download still installs if the user just quits
    updater.allowPrerelease = false;
    updater.logger = { info: log, warn: log, error: log, debug() {} };
    updater.on('update-available', (info) => publish({ status: 'available', latest: info.version, error: '' }));
    updater.on('update-not-available', (info) => publish({ status: 'current', latest: info.version, error: '' }));
    updater.on('download-progress', (p) => publish({ status: 'downloading', percent: Math.floor(p.percent || 0) }));
    updater.on('update-downloaded', (info) => publish({ status: 'ready', latest: info.version, percent: 100 }));
    // Check failures are settled in check(); only a failed download is shown here.
    updater.on('error', (e) => { if (state.status === 'downloading') publish({ status: 'available', error: String((e && e.message) || e) }); });
    return updater;
  }

  async function check() {
    if (state.status === 'downloading' || state.status === 'ready') return state;
    if (installed) state = { ...state, mode: 'install' };
    if (!installed) {
      const { checkUpdate } = require('../harness/updater');
      const res = await checkUpdate(state.current);
      if (res.error) return publish({ status: 'error', error: res.error });
      return publish({ status: res.update ? 'available' : 'current', latest: res.latest || '', url: res.url || '' });
    }
    publish({ status: 'checking' });
    try { await auto().checkForUpdates(); }
    catch (e) {
      // A release published without latest.yml (every release before this
      // updater) cannot be installed from here; the release page still can.
      const { checkUpdate } = require('../harness/updater');
      const res = await checkUpdate(state.current);
      if (res.error) return publish({ status: 'error', error: String((e && e.message) || e) });
      return publish({ status: res.update ? 'available' : 'current', latest: res.latest || '', url: res.url || '', mode: res.update ? 'download-page' : 'install', error: '' });
    }
    return state;
  }

  async function download() {
    if (state.mode !== 'install') return { ok: false, error: 'This copy cannot update itself', url: state.url };
    if (state.status === 'ready') return { ok: true };
    if (state.status !== 'available' && state.status !== 'downloading') return { ok: false, error: 'No update to download' };
    if (!downloading) {
      publish({ status: 'downloading', percent: 0 });
      downloading = auto().downloadUpdate().finally(() => { downloading = null; });
    }
    try { await downloading; return { ok: true }; }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }

  function install() {
    if (!installed || state.status !== 'ready') return { ok: false, error: 'The update has not finished downloading' };
    // Silent install over the current copy, then start the new version.
    beforeInstall();
    setImmediate(() => auto().quitAndInstall(true, true));
    return { ok: true };
  }

  function start() {
    setTimeout(() => { check().catch(() => {}); }, 15 * 1000).unref?.();
    setInterval(() => { check().catch(() => {}); }, CHECK_MS).unref?.();
  }

  return { start, check, download, install, state: () => state };
}

module.exports = { createAppUpdate };
