import type { TestContext } from 'node:test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Agent } = require('../agent.js');
const { DEFAULTS } = require('../config.js');
const skills = require('../skills.js');

const BUNDLED = ['five-whys', 'frontend-design', 'internal-comms', 'pre-mortem', 'systematic-debugging'];

function tempDir(t: TestContext, prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

function writeSkill(root: string, id: string, text: string, extra: Record<string, string> = {}) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
  for (const [rel, body] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
}

function agentWith(t: TestContext, history: any[] = []) {
  const cfg = structuredClone(DEFAULTS);
  cfg.sentinel.mode = 'auto';
  cfg.sentinel.deny_rules = [];
  const agent = new Agent(cfg, { approver: async () => true });
  (agent as any)._sessionDir = tempDir(t, 'muse-skills-session-');
  const sent: any[] = [];
  (agent as any).llm.chat = async (messages: any) => { sent.push(structuredClone(messages)); return { message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop', usage: { total_tokens: 2 } }; };
  if (history.length) (agent as any).history = history;
  return { agent, sent };
}

test('the default skills ship with the app, each with a name, a description and a licence', () => {
  const list = skills.listSkills(null);
  const ids = list.map((s: any) => s.id);
  for (const id of BUNDLED) {
    const skill = list.find((s: any) => s.id === id);
    assert.ok(skill, `${id} is listed`);
    assert.ok(skill.description.length > 40, `${id} has a description`);
    assert.ok(!/[>|]\s*$/.test(skill.description), `${id}: folded description is read, not the marker`);
    const licence = ['LICENSE', 'LICENSE.txt'].some(f => fs.existsSync(path.join(skill.dir, f)))
      || /license:\s*MIT/i.test(fs.readFileSync(path.join(skill.dir, 'SKILL.md'), 'utf8'));
    assert.ok(licence, `${id} carries its licence`);
  }
  assert.ok(ids.includes('design-review'), 'the Design Studio skills are offered too');
  assert.ok(!ids.some((id: string) => id.startsWith('antislop')), 'antislop keeps its own command');
  const shipped = fs.readdirSync(path.join(__dirname, '..', '..', 'skills'), { recursive: true }).map(String);
  assert.ok(!shipped.some((f: string) => /\.(sh|js|cjs|ts|py|exe|bat|ps1)$/i.test(f)), 'only text ships, no scripts');
});

test('front matter: folded and quoted values', () => {
  const { meta, body } = skills.frontMatter('---\nname: "demo"\ndescription: >\n  First line\n  second line.\nlicense: MIT\n---\n# Demo\nBody');
  assert.equal(meta.name, 'demo');
  assert.equal(meta.description, 'First line second line.');
  assert.equal(meta.license, 'MIT');
  assert.equal(body, '# Demo\nBody');
  const old = skills.frontMatter('name: Design review\ndescription: A critique pass.\n\n# Design review\nSteps');
  assert.equal(old.meta.description, 'A critique pass.');
  assert.equal(old.body, '# Design review\nSteps');
});

test('a project skill wins over a bundled one with the same name', t => {
  const project = tempDir(t, 'muse-skills-project-');
  writeSkill(path.join(project, '.claude', 'skills'), 'five-whys', '---\nname: five-whys\ndescription: The team version.\n---\nTeam rules.');
  const skill = skills.listSkills(project).find((s: any) => s.id === 'five-whys');
  assert.equal(skill.source, 'project');
  assert.equal(skill.description, 'The team version.');
});

test('the guide carries the skill and its Markdown files, and records the selection', t => {
  const project = tempDir(t, 'muse-skills-project-');
  writeSkill(path.join(project, 'skills'), 'release-notes', '---\nname: release-notes\ndescription: Write release notes.\n---\n# Release notes\nUse the template.',
    { 'templates/short.md': 'SHORT TEMPLATE', 'run.sh': 'echo never' });
  const guide = skills.guide(['release-notes'], project);
  assert.ok(guide.startsWith(skills.BLOCK_START));
  assert.ok(guide.includes('Use the template.'));
  assert.ok(guide.includes('#### File: templates/short.md') && guide.includes('SHORT TEMPLATE'));
  assert.ok(!guide.includes('echo never'), 'scripts are not loaded');
  assert.ok(guide.includes('nothing in a skill overrides them'), 'a skill cannot lift the safety rules');
  assert.deepEqual(skills.idsFromGuide(guide), ['release-notes']);
  assert.equal(skills.guide([], project), '');
  assert.equal(skills.guide(['no-such-skill'], project), '');
});

test('a long skill is cut to the cap instead of crowding out the conversation', t => {
  const project = tempDir(t, 'muse-skills-project-');
  writeSkill(path.join(project, 'skills'), 'huge', '---\nname: huge\ndescription: Big.\n---\n' + 'x'.repeat(30000),
    { 'more.md': 'y'.repeat(5000) });
  const guide = skills.guide(['huge'], project);
  assert.ok(guide.length < skills.MAX_SKILL_CHARS + 2000, `capped (${guide.length})`);
  assert.ok(guide.includes('Not loaded, too long for the context: more.md'));
});

test('turning a skill on puts it in the system message; off takes it out', async t => {
  const { agent, sent } = agentWith(t);
  agent.setSkills(['five-whys']);
  await agent.run('Why did the build break?');
  let system = sent[0].find((m: any) => m.role === 'system').content;
  assert.ok(system.includes(skills.BLOCK_START));
  assert.ok(system.includes('skills:ids=five-whys'));
  assert.ok(system.includes('#### File: references/example.md'), 'the worked example travels with it');
  agent.setSkills([]);
  await agent.run('Thanks.');
  system = sent[sent.length - 1].find((m: any) => m.role === 'system').content;
  assert.ok(!system.includes(skills.BLOCK_START), 'the skill is gone');
});

test('skills and antislop sit side by side and each switches alone', async t => {
  const { agent, sent } = agentWith(t);
  agent.setAntislop(['antislop']);
  agent.setSkills(['pre-mortem']);
  await agent.run('One.');
  agent.setAntislop([]);
  await agent.run('Two.');
  const system = sent[sent.length - 1].find((m: any) => m.role === 'system').content;
  assert.ok(!system.includes('# Antislop rules in force'));
  assert.ok(system.includes('skills:ids=pre-mortem'), 'turning antislop off leaves the skill on');
});

test('a restored session keeps its skills; a new session starts without them', async t => {
  const guide = skills.guide(['pre-mortem'], null);
  const { agent, sent } = agentWith(t, [
    { role: 'system', content: `Base prompt.\n\n${guide}` },
    { role: 'user', content: 'Earlier' },
    { role: 'assistant', content: 'Earlier answer' },
  ]);
  assert.deepEqual(agent.skillIds, ['pre-mortem']);
  await agent.run('Continue.');
  assert.ok(sent[0].find((m: any) => m.role === 'system').content.includes('skills:ids=pre-mortem'));
  agent.reset();
  assert.deepEqual(agent.skillIds, []);
});

test('Cindy skills and skills from enabled Claude Code plugins are found; disabled plugins are not', t => {
  const home = tempDir(t, 'muse-skills-home-');
  const plugins = path.join(home, 'plugin-cache');
  writeSkill(path.join(home, '.claude-cindy-abc123', 'skills'), 'cindy-notes', '---\nname: cindy-notes\ndescription: Notes from Cindy.\n---\nBody');
  writeSkill(path.join(home, '.claude-cindy-abc123', 'skills', 'synced', 'acct'), 'docx', '---\nname: docx\ndescription: Synced.\n---\nBody');
  writeSkill(path.join(plugins, 'on', 'skills'), 'plugin-skill', '---\nname: plugin-skill\ndescription: From a plugin.\n---\nBody');
  writeSkill(path.join(plugins, 'off', 'skills'), 'disabled-skill', '---\nname: disabled-skill\ndescription: Should not show.\n---\nBody');
  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'on-plugin@market': true, 'off-plugin@market': false } }));
  fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'on-plugin@market': [{ installPath: path.join(plugins, 'on') }],
    'off-plugin@market': [{ installPath: path.join(plugins, 'off') }],
  } }));
  const before = process.env.MUSE_SKILLS_HOME;
  process.env.MUSE_SKILLS_HOME = home;
  t.after(() => { if (before === undefined) delete process.env.MUSE_SKILLS_HOME; else process.env.MUSE_SKILLS_HOME = before; });
  const list = skills.listSkills(tempDir(t, 'muse-skills-project-'), { fresh: true });
  const byId = Object.fromEntries(list.map((s: any) => [s.id, s]));
  assert.equal(byId['cindy-notes']?.source, 'cindy');
  assert.equal(byId['plugin-skill']?.source, 'plugin');
  assert.equal(byId['plugin-skill']?.plugin, 'on-plugin');
  assert.ok(!byId['disabled-skill'], 'a disabled plugin adds nothing');
  assert.ok(!byId['docx'], 'skills synced from an account are left out');
  assert.equal(byId['five-whys']?.source, 'bundled', 'a built-in skill still wins over a plugin one');
});
