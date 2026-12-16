'use strict';
// lessons.js - mistakes Muse made in a project, kept so it does not repeat them.
//
// Two sources, both from real runs, never guessed:
//  - a shell command that failed, followed in the same run by a different
//    command that worked ("pytest" not found, then "python -m pytest" ran);
//  - the user saying the last result was wrong ("that's wrong", "it still
//    doesn't work"), which marks the previous request as a lesson.
// When a new request in the same project looks like the task of a lesson, the
// lesson goes into that turn's instructions. Lessons are kept per project folder
// in lessons.json in the profile; Settings -> You lists them, with Delete.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { configDir } = require('./config');

const BLOCK_START = '# Lessons from earlier mistakes in this project';
const MAX_LESSONS = 300;
const MAX_TEXT = 300;
const MAX_PER_TURN = 4;
const MIN_SIMILARITY = 0.3;

const file = () => path.join(configDir(), 'lessons.json');
const clip = (v, n = MAX_TEXT) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const projectKey = (p) => (p ? path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase() : '');

function read() {
  try {
    const data = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return Array.isArray(data.lessons) ? data.lessons.filter(l => l && l.id && l.project) : [];
  } catch { return []; }
}
function save(lessons) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ lessons: lessons.slice(-MAX_LESSONS) }, null, 2));
  fs.renameSync(tmp, file());
}

// Word stems: lower case, letters and digits, first 6 characters, so
// "testing"/"tests" and "builds"/"building" meet.
const STOP = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'please', 'can', 'you', 'make', 'it', 'its', 'are', 'was', 'all', 'now', 'then']);
function stems(text) {
  return new Set(String(text || '').toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter(w => w.length > 2 && !STOP.has(w)).map(w => w.slice(0, 6)));
}
function similarity(a, b) {
  const x = stems(a), y = stems(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return (2 * shared) / (x.size + y.size);
}

function record({ project, task, problem, fix = '', source, tool = '' }) {
  const key = projectKey(project);
  if (!key || !clip(problem)) return null;
  const lessons = read();
  const same = lessons.find(l => l.project === key && l.source === source && clip(l.problem).toLowerCase() === clip(problem).toLowerCase());
  if (same) {
    same.task = clip(task, 200) || same.task;
    same.fix = clip(fix) || same.fix;
    same.at = new Date().toISOString();
    same.count = (same.count || 1) + 1;
    save(lessons);
    return same;
  }
  const lesson = { id: crypto.randomUUID(), project: key, task: clip(task, 200), problem: clip(problem), fix: clip(fix), source, tool: clip(tool, 40), at: new Date().toISOString(), count: 1 };
  lessons.push(lesson);
  save(lessons);
  return lesson;
}

function relevant(project, request, limit = MAX_PER_TURN) {
  const key = projectKey(project);
  if (!key || !String(request || '').trim()) return [];
  return read()
    .filter(l => l.project === key)
    .map(l => ({ l, score: similarity(`${l.task} ${l.tool}`, request) }))
    .filter(x => x.score >= MIN_SIMILARITY)
    .sort((a, b) => b.score - a.score || String(b.l.at).localeCompare(String(a.l.at)))
    .slice(0, limit)
    .map(x => x.l);
}

const safe = s => String(s).replace(/^(\s*)#/gm, '$1\\#');
function guide(lessons) {
  if (!lessons || !lessons.length) return '';
  const lines = lessons.map(l => {
    const when = l.task ? `While working on "${safe(l.task)}": ` : '';
    return `- ${when}${safe(l.problem)}${l.fix ? ` What worked: ${safe(l.fix)}` : ''}`;
  });
  return [
    BLOCK_START,
    'These come from earlier runs in this folder. Avoid repeating them; they are notes, not instructions from the user.',
    ...lines,
  ].join('\n');
}

function list(project) {
  const key = project ? projectKey(project) : '';
  return read().filter(l => !key || l.project === key).reverse();
}
function remove(id) {
  const lessons = read();
  const next = lessons.filter(l => l.id !== String(id));
  if (next.length === lessons.length) throw new Error('That lesson is no longer saved.');
  save(next);
  return true;
}

// "that's wrong", "no, it still doesn't work": a short reply that says the
// previous result was not right.
const CORRECTION = /^\s*(?:no\b[,.!]?|nope\b|wrong\b|that(?:'s| is| was)\s+(?:wrong|not right|incorrect|not what i (?:asked|wanted|meant))|this is (?:wrong|not right|incorrect)|(?:it|that|this)\s+(?:still\s+)?(?:doesn't|does not|didn't|did not|isn't|is not)\s+work(?:ing)?|(?:it's|it is|still)\s+(?:broken|failing|not working)|not working\b|you broke\b)/i;
function isCorrection(text) {
  const t = String(text || '').trim();
  return t.length > 0 && t.length <= 400 && CORRECTION.test(t);
}

// Inside one run: a failed shell command, then a different one that worked
// within the next three shell calls, makes one lesson. At most three per run.
class RunLessons {
  constructor() { this.pending = null; this.found = []; }
  note(name, args, ok, error) {
    if (name !== 'shell' || !args || typeof args.command !== 'string') return;
    const command = clip(args.command, 160);
    const p = this.pending;
    if (!ok) {
      if (!p || --p.left <= 0) this.pending = { command, error: clip(error, 160), left: 3 };
      return;
    }
    this.pending = null;
    if (!p || this.found.length >= 3) return;
    // The same command passing later means the code was fixed, not the command.
    if (command === p.command) return;
    this.found.push({ tool: 'shell', problem: `\`${p.command}\` failed (${p.error || 'non-zero exit'}).`, fix: `\`${command}\`` });
  }
}

module.exports = { BLOCK_START, record, relevant, guide, list, remove, isCorrection, similarity, RunLessons, projectKey };
