'use strict';
// shell-snapshot.js - makes file changes from shell commands undoable in git projects.
//
// A shell command has no hook before each file it touches, so the pre-image is
// worked out from git instead:
//  - before the command: `git status` lists the files that already differ from
//    git, and their current content is kept in memory (they have no other copy);
//  - after the command: `git status` again. A file that was clean before gets
//    its pre-image from the index (`git show :path`); a file that was dirty
//    before gets the kept copy, if the command changed it; a new untracked file
//    was created by the command, so undo deletes it.
// The pre-images go into the run's checkpoint, so the usual undo rules apply:
// a file changed again after the run is left alone.
// Outside a git work tree nothing is tracked. Ignored files (build output,
// node_modules) are not tracked either.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const MAX_KEEP_BYTES = 2 * 1024 * 1024;
const MAX_KEEP_FILES = 300;

function git(cwd, args, encoding = 'utf8') {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, encoding, maxBuffer: 64 * 1024 * 1024, timeout: 15000, windowsHide: true },
      (err, stdout) => resolve(err ? null : stdout));
  });
}

const hashOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
function readOrNull(abs) { try { return fs.readFileSync(abs); } catch { return null; } }

// Paths (relative to the repo root) that differ from git, renames included.
async function dirtyPaths(root) {
  const out = await git(root, ['-c', 'core.quotepath=off', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (out === null) return null;
  const parts = out.split('\0');
  const paths = new Map();   // rel -> untracked?
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const code = entry.slice(0, 2);
    paths.set(entry.slice(3), code === '??');
    if (code[0] === 'R' || code[0] === 'C') { i++; if (parts[i]) paths.set(parts[i], false); }
  }
  return paths;
}

async function before(cwd) {
  try {
    const top = await git(cwd, ['rev-parse', '--show-toplevel']);
    if (!top || !top.trim()) return null;
    let root = path.resolve(top.trim());
    try { root = fs.realpathSync.native(root); } catch { /* keep the resolved form */ }
    const dirty = await dirtyPaths(root);
    if (!dirty) return null;
    const kept = new Map();   // rel -> { hash, content } | { hash: null } | { tooBig: true }
    let count = 0;
    for (const rel of dirty.keys()) {
      const abs = path.join(root, rel);
      let stat = null;
      try { stat = fs.statSync(abs); } catch { /* deleted before the command */ }
      if (stat && !stat.isFile()) continue;
      if (!stat) { kept.set(rel, { hash: null, content: null }); continue; }
      if (stat.size > MAX_KEEP_BYTES || ++count > MAX_KEEP_FILES) { kept.set(rel, { tooBig: true }); continue; }
      const content = readOrNull(abs);
      kept.set(rel, content === null ? { tooBig: true } : { hash: hashOf(content), content });
    }
    return { root, kept };
  } catch { return null; }
}

// Hands the pre-image of every file the command changed to the checkpoint.
// Returns the absolute paths it recorded.
async function after(state, checkpoint) {
  if (!state || !checkpoint || typeof checkpoint.recordContent !== 'function') return [];
  const recorded = [];
  try {
    const now = await dirtyPaths(state.root);
    if (!now) return [];
    const candidates = new Set([...now.keys(), ...state.kept.keys()]);
    for (const rel of candidates) {
      const abs = path.join(state.root, rel);
      const current = readOrNull(abs);
      const prior = state.kept.get(rel);
      if (prior) {
        if (prior.tooBig) {
          // Kept no copy: only report it when it may have changed.
          if (now.has(rel)) { await checkpoint.recordContent(abs, null, true); recorded.push(abs); }
          continue;
        }
        const curHash = current === null ? null : hashOf(current);
        if (curHash === prior.hash) continue;          // the command left it alone
        await checkpoint.recordContent(abs, prior.content);
        recorded.push(abs);
        continue;
      }
      // Clean before the command, so git holds its pre-image (or it is new).
      if (now.get(rel) === true) { await checkpoint.recordContent(abs, null); recorded.push(abs); continue; }
      const fromIndex = await git(state.root, ['show', `:${rel.replace(/\\/g, '/')}`], 'buffer');
      if (fromIndex === null) { await checkpoint.recordContent(abs, null); recorded.push(abs); continue; }
      if (fromIndex.length > MAX_KEEP_BYTES) { await checkpoint.recordContent(abs, null, true); recorded.push(abs); continue; }
      await checkpoint.recordContent(abs, fromIndex);
      recorded.push(abs);
    }
  } catch { /* tracking never breaks a command */ }
  return recorded;
}

module.exports = { before, after };
