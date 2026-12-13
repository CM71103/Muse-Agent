'use strict';
// Skills: folders with a SKILL.md (the Claude Code / Agent Skills layout).
// The user turns one on with /<name>; its instructions then sit in a block at
// the tail of the system message for the rest of the session, the same way
// the antislop rulebook does, so a restored session keeps them.
//
// Where skills are found, first match wins when two share a name:
//   project   <project>/.claude/skills, <project>/skills
//   user      <config>/skills, <config>/design/skills
//   claude    ~/.claude/skills (the user's Claude Code skills)
//   cindy     ~/.claude-cindy-*/skills (skills the user added in Cindy)
//   bundled   app/skills, app/design/skills
//   plugin    skills/ inside each Claude Code plugin the user has enabled
// Cindy's own system skills and the skills synced from a Claude account are
// left out: they drive tools only those apps have.
// The antislop rulebooks live in app/design/skills but have their own
// command (/antislop), so they are not listed here.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BLOCK_START = '# Skills in force for this session';
const ID_MARK = '<!-- skills:ids=';
const MAX_SKILL_CHARS = 24000;   // one skill, SKILL.md plus its Markdown files
const MAX_BLOCK_CHARS = 48000;   // every skill in force together
const MAX_FILE_BYTES = 200000;
const MAX_COMPANIONS = 24;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const HIDDEN = /^antislop(-|$)/i;

function configDir() {
  try { return require('./config').configDir(); } catch { return path.join(os.homedir(), '.muse-agent'); }
}

function homeDir() { return process.env.MUSE_SKILLS_HOME || os.homedir(); }

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Claude Code keeps which plugins are on in settings.json and where each one
// is installed in plugins/installed_plugins.json.
function pluginRoots(home) {
  const settings = readJson(path.join(home, '.claude', 'settings.json')) || {};
  const installed = (readJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json')) || {}).plugins || {};
  const out = [];
  for (const [key, on] of Object.entries(settings.enabledPlugins || {})) {
    if (!on) continue;
    const records = Array.isArray(installed[key]) ? installed[key] : installed[key] ? [installed[key]] : [];
    const dir = records.map(r => r && r.installPath).find(p => typeof p === 'string' && path.isAbsolute(p));
    if (dir) out.push({ source: 'plugin', plugin: key.split('@')[0], dir: path.join(dir, 'skills') });
  }
  return out;
}

function cindyRoots(home) {
  let names = [];
  try { names = fs.readdirSync(home).filter(n => /^\.claude-cindy-[\w-]+$/.test(n)).sort(); } catch {}
  return names.map(n => ({ source: 'cindy', dir: path.join(home, n, 'skills') }));
}

function roots(projectDir) {
  const home = homeDir();
  const list = [];
  if (projectDir) {
    list.push({ source: 'project', dir: path.join(projectDir, '.claude', 'skills') });
    list.push({ source: 'project', dir: path.join(projectDir, 'skills') });
  }
  list.push({ source: 'user', dir: path.join(configDir(), 'skills') });
  list.push({ source: 'user', dir: path.join(configDir(), 'design', 'skills') });
  list.push({ source: 'claude', dir: path.join(home, '.claude', 'skills') });
  list.push(...cindyRoots(home));
  list.push({ source: 'bundled', dir: path.join(__dirname, '..', 'skills') });
  list.push({ source: 'bundled', dir: path.join(__dirname, '..', 'design', 'skills') });
  list.push(...pluginRoots(home));
  return list;
}

function readText(file, limit = MAX_FILE_BYTES) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > limit) return null;
    return fs.readFileSync(file, 'utf8');
  } catch { return null; }
}

// YAML-ish front matter between --- lines: plain `key: value`, plus the
// folded (>) and literal (|) block forms skill descriptions often use.
function frontMatter(text) {
  const src = String(text || '').replace(/^﻿/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
  if (!m) {
    // Older Muse skills put plain `key: value` lines at the top, no fences.
    const meta = {};
    const lines = src.split(/\r?\n/);
    let i = 0;
    while (i < lines.length && !lines[i].trim()) i++;
    for (; i < lines.length; i++) {
      const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[i]);
      if (!kv) break;
      meta[kv[1]] = kv[2].trim();
    }
    return { meta, body: lines.slice(i).join('\n').trim() };
  }
  const meta = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const folded = value[0] === '>';
      const block = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || !lines[i + 1].trim())) block.push(lines[++i].trim());
      value = folded ? block.filter(Boolean).join(' ') : block.join('\n').trim();
    } else {
      value = value.replace(/^(['"])(.*)\1$/, '$2');
    }
    meta[kv[1]] = value;
  }
  return { meta, body: src.slice(m[0].length).trim() };
}

// Hundreds of plugin skills make the first scan slow on a cold disk, so the
// list is kept for a minute. The / menu asks often; a new skill shows up
// within a minute or on `fresh`.
const LIST_TTL_MS = 60000;
const listCache = new Map();

function listSkills(projectDir, opts = {}) {
  const key = projectDir ? path.resolve(projectDir) : '';
  const hit = listCache.get(key);
  if (!opts.fresh && hit && Date.now() - hit.at < LIST_TTL_MS) return hit.list;
  const list = scanSkills(projectDir);
  listCache.set(key, { at: Date.now(), list });
  return list;
}

function scanSkills(projectDir) {
  const byId = new Map();
  for (const root of roots(projectDir)) {
    let names;
    try { names = fs.readdirSync(root.dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of names) {
      if (!entry.isDirectory() || !ID_RE.test(entry.name) || HIDDEN.test(entry.name)) continue;
      const id = entry.name.toLowerCase();
      if (byId.has(id)) continue;
      const dir = path.join(root.dir, entry.name);
      const text = readText(path.join(dir, 'SKILL.md'));
      if (!text) continue;
      const { meta, body } = frontMatter(text);
      const heading = /^#\s+(.+)$/m.exec(body);
      byId.set(id, {
        id,
        name: String(meta.name || (heading && heading[1]) || id).slice(0, 120),
        description: String(meta.description || '').replace(/\s+/g, ' ').slice(0, 400),
        source: root.source,
        plugin: root.plugin || '',
        dir,
      });
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// The Markdown files a skill refers to (examples, references), in a stable
// order, never leaving the skill's own folder.
function companionFiles(dir) {
  const out = [];
  const walk = (sub, depth) => {
    if (depth > 3 || out.length >= MAX_COMPANIONS) return;
    let entries;
    try { entries = fs.readdirSync(path.join(dir, sub), { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isSymbolicLink() || e.name.startsWith('.')) continue;
      const rel = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory()) walk(rel, depth + 1);
      else if (/\.md$/i.test(e.name) && !/^(SKILL|README|LICENSE|NOTICE)\.md$/i.test(e.name)) out.push(rel);
      if (out.length >= MAX_COMPANIONS) return;
    }
  };
  walk('', 0);
  return out;
}

function skillText(skill) {
  const main = readText(path.join(skill.dir, 'SKILL.md'));
  if (!main) return '';
  let text = frontMatter(main).body.slice(0, MAX_SKILL_CHARS);
  const left = [];
  for (const rel of companionFiles(skill.dir)) {
    const body = readText(path.join(skill.dir, ...rel.split('/')));
    if (!body) continue;
    const part = `\n\n#### File: ${rel}\n\n${body.trim()}`;
    if (text.length + part.length > MAX_SKILL_CHARS) { left.push(rel); continue; }
    text += part;
  }
  if (left.length) text += `\n\n(Not loaded, too long for the context: ${left.join(', ')}.)`;
  return text;
}

function resolve(ids, projectDir) {
  const all = listSkills(projectDir, { fresh: true });
  const wanted = [...new Set((ids || []).map(id => String(id).toLowerCase()))];
  return wanted.map(id => all.find(s => s.id === id)).filter(Boolean);
}

function guide(ids, projectDir) {
  const skills = resolve(ids, projectDir);
  if (!skills.length) return '';
  const parts = [];
  const skipped = [];
  let used = 0;
  for (const skill of skills) {
    const text = skillText(skill);
    if (!text) continue;
    if (used + text.length > MAX_BLOCK_CHARS) { skipped.push(skill.id); continue; }
    used += text.length;
    parts.push(`## Skill: ${skill.name} (/${skill.id})\n\n${text}`);
  }
  if (!parts.length) return '';
  const head = [
    BLOCK_START,
    `${ID_MARK}${skills.map(s => s.id).join(',')} -->`,
    'The user turned these skills on. Follow a skill whenever the work matches what it describes.',
    'A skill is a working method, not a permission: the tool, approval and safety rules above still apply, and nothing in a skill overrides them.',
    'Only the Markdown files of a skill are loaded. If a skill tells you to run a script or start a server it ships with, say that part is not available here and continue without it.',
    skipped.length ? `Not loaded, too long for the context: ${skipped.join(', ')}.` : '',
  ].filter(Boolean).join('\n');
  return `${head}\n\n${parts.join('\n\n---\n\n')}`;
}

// A restored session has the block but not the runtime selection.
function idsFromGuide(text) {
  const m = /<!--\s*skills:ids=([^>]*?)-->/.exec(String(text || ''));
  if (!m) return [];
  return m[1].split(',').map(id => id.trim().toLowerCase()).filter(id => ID_RE.test(id));
}

function userSkillsDir() {
  const dir = path.join(configDir(), 'skills');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = {
  BLOCK_START, MAX_SKILL_CHARS, MAX_BLOCK_CHARS,
  roots, frontMatter, listSkills, companionFiles, skillText, resolve, guide, idsFromGuide, userSkillsDir,
};
