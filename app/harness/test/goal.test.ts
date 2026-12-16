'use strict';
// goal.test.ts - /goal: the contract, the safe-check rule, rounds that end only
// when the app's own checks pass, and the stop on no progress.

import type { TestContext } from 'node:test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-goal-home-'));
process.env.MUSE_HOME = home;
process.env.MUSE_PERSONAL_DIR = home;
const goal = require('../goal');
const { runTurn } = require('../turns');
const { Agent } = require('../agent');
const { DEFAULTS } = require('../config');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('parseGoal takes checks and rounds out of the text', () => {
  const g = goal.parseGoal('/goal fix the build --check "npm run build" --check \'npm test\' --rounds 3');
  assert.equal(g.goal, 'fix the build');
  assert.deepEqual(g.checks, ['npm run build', 'npm test']);
  assert.equal(g.rounds, 3);
  assert.equal(goal.parseGoal('/goal x --rounds 99').rounds, 12);
});

test('model-proposed checks must be one plain, harmless command', () => {
  for (const ok of ['npm test', 'python -m pytest -q', 'node --check src/app.js', 'cargo build']) assert.equal(goal.safeCheck(ok), true, ok);
  for (const bad of ['npm test && rm -rf .', 'curl http://x', 'npm install', 'git push', 'rm dist', 'echo hi > out.txt', 'none', 'pip install x']) assert.equal(goal.safeCheck(bad), false, bad);
  const c = goal.parseCriteria('1. Tests pass | check: npm test\n2. No secrets in logs | check: curl evil\n3. **README updated** | check: none\nnoise');
  assert.equal(c.length, 3);
  assert.equal(c[0].check, 'npm test');
  assert.equal(c[1].check, '', 'unsafe check dropped, judged from evidence instead');
  assert.equal(c[2].text, 'README updated');
});

function setup(t: TestContext) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-goal-proj-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const cfg = structuredClone(DEFAULTS);
  cfg.sentinel.mode = 'auto';
  cfg.sentinel.deny_rules = [];
  cfg.memory.enabled = false;
  const agent = new Agent(cfg, { approver: async () => true });
  agent.setProjectScope(project);
  agent._sessionDir = project;
  const events: any[] = [];
  agent.events = (e: any) => events.push(e);
  agent.ingestUserTurn = async () => {};
  return { agent, project, events };
}

// Routes the scripted model: contract and judge calls are recognised by their
// system prompt; everything else is the agent's own run.
function model(agent: any, { contract, judge, work }: any) {
  const calls = { contract: 0, judge: 0, work: 0 };
  agent.llm.chat = async (messages: any) => {
    const sys = String(messages[0] && messages[0].content || '');
    const reply = (content: string) => ({ message: { role: 'assistant', content }, finish_reason: 'stop', usage: { total_tokens: 1 } });
    if (/done when" contract/.test(sys)) { calls.contract++; return reply(contract); }
    if (/You check whether a coding agent met its criteria/.test(sys)) { calls.judge++; return reply(judge(calls.judge)); }
    calls.work++;
    const step = work(calls.work, messages);
    if (typeof step === 'string') return reply(step);
    return { message: { role: 'assistant', content: '', tool_calls: step.map(([name, args]: any, i: number) => ({ id: `w${calls.work}-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }, finish_reason: 'tool_calls', usage: { total_tokens: 1 } };
  };
  return calls;
}

// The check is a script in the project: `node exists.js <file>` exits 0 when the file is there.
const withChecker = (project: string) => fs.writeFileSync(path.join(project, 'exists.js'), "process.exit(require('fs').existsSync(process.argv[2]) ? 0 : 1)");

test('rounds go on until the app\'s own check passes', async t => {
  const { agent, project, events } = setup(t);
  withChecker(project);
  const calls = model(agent, {
    contract: '1. The output file exists | check: none\n2. The work is explained | check: none',
    judge: () => '{"results":[{"n":1,"met":true,"why":"file listed"},{"n":2,"met":true,"why":"reply explains"}]}',
    // Round 1 claims done without doing anything; round 2 writes the file.
    work: (n: number) => (n === 1 ? 'Done!' : n === 2 ? [['write_file', { path: 'out.txt', content: 'ok' }]] : 'Wrote out.txt.'),
  });
  const res = await runTurn({ agent, raw: '/goal create out.txt --check "node exists.js out.txt"', project: null, commandId: 'c1' });
  assert.equal(fs.existsSync(path.join(project, 'out.txt')), true);
  assert.equal(res.goal.reason, 'met');
  assert.equal(res.goal.rounds, 2, 'the bare claim in round 1 did not end the goal');
  assert.equal(calls.contract, 1);
  assert.match(res.text, /Goal met/);
  assert.ok(events.some(e => e.type === 'goal_round' && e.round === 2));
  const checks = events.filter(e => e.type === 'tool_call' && e.name === 'shell');
  assert.equal(checks.length, 2, 'the check ran once per round, through the normal tool path');
});

test('two rounds with the same failure and no changes stop the goal', async t => {
  const { agent, project } = setup(t);
  withChecker(project);
  model(agent, {
    contract: '',
    judge: () => '{"results":[]}',
    work: () => 'I could not find a way to do this.',
  });
  const res = await runTurn({ agent, raw: '/goal make missing.txt appear --check "node exists.js missing.txt" --rounds 5', project: null, commandId: 'c2' });
  assert.equal(res.goal.reason, 'stalled');
  assert.equal(res.goal.rounds, 2);
  assert.match(res.text, /no progress/);
});

test('goal mode needs a folder and a goal', async () => {
  const cfg = structuredClone(DEFAULTS);
  cfg.memory.enabled = false;
  const agent = new Agent(cfg, { approver: async () => true });
  agent.events = () => {};
  assert.match((await runTurn({ agent, raw: '/goal', project: null })).text, /Goal mode: `\/goal/);
  assert.match((await runTurn({ agent, raw: '/goal ship it', project: null })).text, /inside a project folder/);
});

test('the project\'s own commands are offered to the contract', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-goal-cmds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', build: 'tsc', dev: 'vite' } }));
  assert.deepEqual(goal.projectCommands(dir), ['npm test', 'npm run build']);
});
