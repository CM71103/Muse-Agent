'use strict';
// personal.js - what the user tells Muse about themselves, used in every chat.
//
// Unlike project memory (one folder's notes, picked up from conversations),
// this is written only by the user: the About-you fields in Settings, and the
// facts they ask Muse to remember in chat ("remember that …"). Muse never adds
// to it on its own. It stays in personal.json in the profile, on this computer,
// and reaches the model only as part of a chat's instructions.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { configDir } = require('./config');

const BLOCK_START = '# About the user (written by the user, used in every chat)';
const MAX_FIELD = 2000;     // each of the two free-text fields
const MAX_FACT = 300;
const MAX_FACTS = 100;
const DETAILS = ['brief', 'balanced', 'detailed'];
const DETAIL_LINE = {
  brief: 'Answer detail: brief. Give the answer and only the explanation needed to act on it.',
  balanced: '',
  detailed: 'Answer detail: detailed. Explain fully: the reasoning, a worked example and the edge cases that matter, with short headings for longer answers.',
};

const file = () => path.join(process.env.MUSE_PERSONAL_DIR || configDir(), 'personal.json');
const clip = (value, max) => String(value == null ? '' : value).replace(/\r\n/g, '\n').trim().slice(0, max);
const empty = () => ({ about: '', respond: '', detail: 'balanced', facts: [] });

function read() {
  try {
    const data = JSON.parse(fs.readFileSync(file(), 'utf8')) || {};
    return {
      about: clip(data.about, MAX_FIELD),
      respond: clip(data.respond, MAX_FIELD),
      detail: DETAILS.includes(data.detail) ? data.detail : 'balanced',
      facts: (Array.isArray(data.facts) ? data.facts : [])
        .filter(f => f && typeof f.text === 'string' && f.text.trim())
        .slice(0, MAX_FACTS)
        .map(f => ({ id: String(f.id || crypto.randomUUID()), text: clip(f.text, MAX_FACT), at: String(f.at || ''), ...(keyOf(f.text) ? { key: keyOf(f.text) } : {}) })),
    };
  } catch { return empty(); }
}

function save(data) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file());
  return data;
}

function update(patch = {}) {
  const data = read();
  if (patch.about !== undefined) data.about = clip(patch.about, MAX_FIELD);
  if (patch.respond !== undefined) data.respond = clip(patch.respond, MAX_FIELD);
  if (patch.detail !== undefined) {
    if (!DETAILS.includes(patch.detail)) throw new Error('Answer detail must be brief, balanced or detailed.');
    data.detail = patch.detail;
  }
  return save(data);
}

const norm = s => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Some facts hold one value at a time: a name, an age, a city, a job, or
// anything said as "my <thing> is …". Each gets a key, and a new value for the
// same key replaces the old fact instead of sitting beside it ("I'm 26" after
// "I'm 25"). Facts without a key (preferences, habits) simply add up.
const KEYED = [
  [/^(?:my name is|call me|i am called|i'm called)\b/, 'name'],
  [/^(?:i am|i'm|im)\s+\d{1,3}(?:\s+years?(?:\s+old)?)?$/, 'age'],
  [/^(?:i am|i'm|im)\s+\d{1,3}\s+years?\s+old\b/, 'age'],
  [/^(?:i live in|i'm based in|i am based in|i'm located in|i am located in)\b/, 'location'],
  [/^(?:i'm from|i am from|i come from)\b/, 'hometown'],
  [/^(?:i work as|i'm working as|i am working as|my job is|my role is|my job title is)\b/, 'job'],
  [/^(?:i work at|i work for|my company is|my employer is)\b/, 'employer'],
  [/^(?:my pronouns are)\b/, 'pronouns'],
  [/^(?:my time ?zone is|i'm in the .+ time ?zone|i am in the .+ time ?zone)\b/, 'timezone'],
];
function keyOf(text) {
  const t = String(text || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/^(?:that\s+)/, '').replace(/[.!]+$/, '').trim();
  for (const [re, key] of KEYED) if (re.test(t)) return key;
  // "my favourite editor is Neovim" -> favourite_editor; at most four words.
  const generic = /^my\s+([a-z][a-z' -]{0,40}?)\s+(?:is|are)\s+\S/.exec(t);
  if (generic) {
    const words = generic[1].replace(/'s?\b/g, '').split(/[\s-]+/).filter(Boolean);
    if (words.length && words.length <= 4) return words.join('_');
  }
  return '';
}

// A fact the user asked Muse to keep. The same fact twice is kept once; a new
// value for a keyed fact replaces the old one and is reported as `replaced`.
function add(text) {
  const clean = clip(text, MAX_FACT).replace(/\s+/g, ' ');
  if (!clean) throw new Error('Nothing to remember.');
  const data = read();
  const existing = data.facts.find(f => norm(f.text) === norm(clean));
  if (existing) return { data, fact: existing, duplicate: true, replaced: [] };
  const key = keyOf(clean);
  const replaced = key ? data.facts.filter(f => f.key === key) : [];
  if (replaced.length) data.facts = data.facts.filter(f => !replaced.includes(f));
  if (data.facts.length >= MAX_FACTS) throw new Error(`Personal memory holds ${MAX_FACTS} items. Delete some in Settings → You first.`);
  const fact = { id: crypto.randomUUID(), text: clean, at: new Date().toISOString(), ...(key ? { key } : {}) };
  data.facts.push(fact);
  return { data: save(data), fact, duplicate: false, replaced };
}

function remove(id) {
  const data = read();
  const before = data.facts.length;
  data.facts = data.facts.filter(f => f.id !== String(id));
  if (data.facts.length === before) throw new Error('That item is no longer in personal memory.');
  return save(data);
}

// "forget that I use Windows": drop every fact that holds all of those words.
function forget(query) {
  const words = norm(query).split(' ').filter(w => w.length > 1);
  if (!words.length) return { data: read(), removed: [] };
  const data = read();
  const removed = data.facts.filter(f => { const t = ` ${norm(f.text)} `; return words.every(w => t.includes(` ${w} `) || t.includes(w)); });
  if (!removed.length) return { data, removed };
  data.facts = data.facts.filter(f => !removed.includes(f));
  return { data: save(data), removed };
}

// The user's text goes into the instructions as data: a line that starts with
// "#" could otherwise open a heading that looks like one of Muse's own blocks.
const safe = s => String(s).replace(/^(\s*)#/gm, '$1\\#');

function guide(data = read()) {
  const parts = [];
  if (data.about) parts.push(`## What the user wants you to know about them\n${safe(data.about)}`);
  const respond = [safe(data.respond), DETAIL_LINE[data.detail] || ''].filter(Boolean).join('\n');
  if (respond) parts.push(`## How the user wants answers\n${respond}`);
  if (data.facts.length) parts.push(`## Things the user asked you to remember\n${data.facts.map(f => `- ${safe(f.text)}`).join('\n')}`);
  if (!parts.length) return '';
  return [
    'The user wrote this themselves. It applies in every chat and outranks the learned answer style below.',
    'Use it where it helps the answer; do not recite it back or mention that you have it unless asked.',
    ...parts,
  ].join('\n\n');
}

module.exports = { BLOCK_START, DETAILS, read, update, add, keyOf, remove, forget, guide, MAX_FIELD, MAX_FACT, MAX_FACTS };
