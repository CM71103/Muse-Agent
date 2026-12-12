'use strict';
// app-update.test.js - the in-app Update button's state machine, without
// Electron: only the installed Windows copy may download and install; the
// portable exe and dev runs fall back to the release page.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAppUpdate } = require('../../main/app-update');

const fakeApp = (isPackaged) => ({ isPackaged, getVersion: () => '0.1.14' });

test('portable exe opens the release page instead of installing', async () => {
  process.env.PORTABLE_EXECUTABLE_FILE = 'C:\\MuseAgent-portable.exe';
  try {
    const u = createAppUpdate({ app: fakeApp(true), send() {} });
    assert.equal(u.state().mode, 'download-page');
    const r = await u.download();
    assert.equal(r.ok, false);
    assert.equal(u.install().ok, false);
  } finally { delete process.env.PORTABLE_EXECUTABLE_FILE; }
});

test('dev run never installs', () => {
  const u = createAppUpdate({ app: fakeApp(false), send() {} });
  assert.equal(u.state().mode, 'download-page');
  assert.equal(u.install().ok, false);
});

test('installed copy refuses to install before a download finished', { skip: process.platform !== 'win32' }, async () => {
  let quit = false;
  const u = createAppUpdate({ app: fakeApp(true), send() {}, beforeInstall: () => { quit = true; } });
  assert.equal(u.state().mode, 'install');
  assert.equal(u.install().ok, false);
  assert.equal(quit, false, 'must not mark the app as quitting without a downloaded update');
  const r = await u.download();
  assert.equal(r.ok, false, 'nothing to download before a check found an update');
});
