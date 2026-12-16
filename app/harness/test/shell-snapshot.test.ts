'use strict';
// shell-snapshot.test.ts - in a git project, undo puts back what a shell
// command changed: edited, created and deleted files, and files that already
// had uncommitted work before the command.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-shellsnap-home-'));
process.env.MUSE_HOME = home;
const checkpoint = require('../checkpoint');
const { buildTools } = require('../tools');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

let hasGit = true;
try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { hasGit = false; }

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-shellsnap-'));
  const g = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'test');
  g('config', 'core.autocrlf', 'false');
  for (const [name, body] of [['a.txt', 'a1'], ['b.txt', 'b1'], ['d.txt', 'd1']]) fs.writeFileSync(path.join(dir, name), body);
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  return dir;
}

const node = (code: string) => `node -e "${code}"`;

test('undo restores what a shell command changed in a git project', { skip: !hasGit && 'git not installed' }, async () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b2 uncommitted');   // work in progress before the run
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'untracked, untouched');
  const shell = buildTools({}, {}).tools.find((t: any) => t.name === 'shell');
  const ck = checkpoint.begin('run-shell-1', 'sess');
  const res = await shell.run({ command: node("const f=require('fs');f.writeFileSync('a.txt','a2');f.writeFileSync('b.txt','b3');f.writeFileSync('c.txt','new');f.unlinkSync('d.txt')") }, { cwd: dir, checkpoint: ck });
  assert.equal(res.ok, true, res.output);
  const entries = ck.finalize();
  const names = entries.map((e: any) => path.basename(e.path)).sort();
  assert.deepEqual(JSON.parse(JSON.stringify(names)), ['a.txt', 'b.txt', 'c.txt', 'd.txt'], 'keep.txt was not touched');

  const undo = checkpoint.undo('run-shell-1');
  assert.equal(undo.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'a1');
  assert.equal(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'b2 uncommitted', 'earlier uncommitted work comes back, not the commit');
  assert.equal(fs.existsSync(path.join(dir, 'c.txt')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'd.txt'), 'utf8'), 'd1');
  assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'untracked, untouched');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a command outside git is not tracked and still runs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-shellsnap-nogit-'));
  const shell = buildTools({}, {}).tools.find((t: any) => t.name === 'shell');
  const ck = checkpoint.begin('run-shell-2', 'sess');
  const res = await shell.run({ command: node("require('fs').writeFileSync('x.txt','1')") }, { cwd: dir, checkpoint: ck });
  assert.equal(res.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'x.txt'), 'utf8'), '1');
  assert.deepEqual(ck.finalize(), []);
  fs.rmSync(dir, { recursive: true, force: true });
});
