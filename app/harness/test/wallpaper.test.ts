// The wallpaper handlers in app/main/index.js, run against a temporary config
// folder: a copied picture, refused files, the saved strength and removal.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const main = fs.readFileSync(path.join(__dirname, '../../main/index.js'), 'utf8');
const block = main.slice(main.indexOf('const WALLPAPER_TYPES'), main.indexOf('// Capture the canvas as a PNG'));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

function fixture(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-wallpaper-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, 'config'); fs.mkdirSync(config);
  const handlers: Record<string, Function> = {};
  let nextPick: string | null = null; let trusted = 0;
  const context = {
    fs, path, Buffer, JSON, Math, Number, String, Date, mainWindow: {},
    configDir: () => config,
    requireTrusted: () => { trusted++; },
    ipcMain: { handle: (channel: string, fn: Function) => { handlers[channel] = fn; } },
    dialog: { showOpenDialog: async () => nextPick ? { canceled: false, filePaths: [nextPick] } : { canceled: true, filePaths: [] } },
  };
  vm.runInNewContext(block, context);
  const write = (name: string, data: Buffer) => { const file = path.join(root, name); fs.writeFileSync(file, data); return file; };
  return { handlers, config, write, pick: (file: string | null) => { nextPick = file; }, trusted: () => trusted };
}

test('a chosen picture is copied into the config folder and survives the original', async (t) => {
  const f = fixture(t);
  const source = f.write('holiday.png', PNG);
  f.pick(source);
  const res = await f.handlers['wallpaper:choose']({});
  assert.equal(res.ok, true);
  assert.match(res.wallpaper.dataUrl, /^data:image\/png;base64,/);
  assert.equal(res.wallpaper.name, 'holiday.png');
  assert.equal(res.wallpaper.strength, 50);
  fs.rmSync(source);
  const again = await f.handlers['wallpaper:get']({});
  assert.equal(again.wallpaper.dataUrl, res.wallpaper.dataUrl, 'the copy is used, not the original');
  assert.ok(f.trusted() >= 2, 'every handler checks the sender');
});

test('cancelling, a renamed file, an unknown type and a huge file are refused', async (t) => {
  const f = fixture(t);
  f.pick(null);
  const cancelled = await f.handlers['wallpaper:choose']({});
  assert.equal(cancelled.ok, false); assert.equal(cancelled.cancelled, true);
  f.pick(f.write('fake.png', Buffer.from('not a picture at all, just text')));
  assert.match((await f.handlers['wallpaper:choose']({})).error, /not the picture its name says/);
  f.pick(f.write('notes.gif', Buffer.from('GIF89a')));
  assert.match((await f.handlers['wallpaper:choose']({})).error, /PNG, JPG or WebP/);
  f.pick(f.write('huge.png', Buffer.concat([PNG, Buffer.alloc(21 * 1024 * 1024)])));
  assert.match((await f.handlers['wallpaper:choose']({})).error, /limit is 20 MB/);
  assert.equal((await f.handlers['wallpaper:get']({})).wallpaper, null, 'nothing was saved');
});

test('strength is clamped and kept for the next picture; removing clears the folder', async (t) => {
  const f = fixture(t);
  assert.equal((await f.handlers['wallpaper:strength']({}, 30)).ok, false, 'no picture yet');
  f.pick(f.write('a.png', PNG)); await f.handlers['wallpaper:choose']({});
  assert.equal((await f.handlers['wallpaper:strength']({}, 250)).strength, 100);
  assert.equal((await f.handlers['wallpaper:strength']({}, 'x')).strength, 50);
  await f.handlers['wallpaper:strength']({}, 20);
  f.pick(f.write('b.png', PNG));
  const next = await f.handlers['wallpaper:choose']({});
  assert.equal(next.wallpaper.strength, 20, 'the slider position carries over');
  assert.equal(fs.readdirSync(path.join(f.config, 'wallpaper')).length, 1, 'the old copy is replaced');
  assert.equal((await f.handlers['wallpaper:clear']({})).ok, true);
  assert.equal(fs.readdirSync(path.join(f.config, 'wallpaper')).length, 0);
  assert.equal((await f.handlers['wallpaper:get']({})).wallpaper, null);
});
