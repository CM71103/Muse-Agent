import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { releaseFiles } from '../publish-release.mts';

const names = (v: string) => [`Muse-Agent-Setup-${v}.exe`, `Muse-Agent-Setup-${v}.exe.blockmap`, `MuseAgent-${v}-portable.exe`];

test('a release needs the installer, blockmap, feed and portable exe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-release-'));
  try {
    for (const n of names('1.2.3')) fs.writeFileSync(path.join(dir, n), 'x');
    assert.throws(() => releaseFiles(dir, '1.2.3'), /latest\.yml/);
    fs.writeFileSync(path.join(dir, 'latest.yml'), 'version: 1.2.2\n');
    assert.throws(() => releaseFiles(dir, '1.2.3'), /does not describe version 1\.2\.3/);
    fs.writeFileSync(path.join(dir, 'latest.yml'), 'version: 1.2.3\npath: Muse-Agent-Setup-1.2.3.exe\n');
    assert.equal(releaseFiles(dir, '1.2.3').length, 4);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
