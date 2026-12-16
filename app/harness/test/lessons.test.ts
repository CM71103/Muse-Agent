'use strict';
// lessons.test.ts - mistakes Muse made in a project folder come back the next
// time a similar task starts there, and nowhere else.

import type { TestContext } from 'node:test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-lessons-home-'));
process.env.MUSE_HOME = home;
process.env.MUSE_PERSONAL_DIR = home;
const lessons = require('../lessons');
const { Agent } = require('../agent');
const { DEFAULTS } = require('../config');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

function setup(t: TestContext) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-lessons-proj-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const cfg = structuredClone(DEFAULTS);
  cfg.sentinel.mode = 'auto';
  cfg.sentinel.deny_rules = [];
  cfg.memory.enabled = false;
  const agent = new Agent(cfg, { approver: async () => true });
  agent.setProjectScope(project);
  agent._sessionDir = project;
  agent.events = () => {};
  return { agent, project };
}
function script(agent: any, replies: any[]) {
  const sent: any[] = [];
  agent.llm.chat = async (messages: any) => {
    sent.push(structuredClone(messages));
    const next = replies.shift();
    if (next === undefined || typeof next === 'string') return { message: { role: 'assistant', content: next || 'done' }, finish_reason: 'stop', usage: { total_tokens: 1 } };
    return { message: { role: 'assistant', content: '', tool_calls: next.map(([name, args]: any, i: number) => ({ id: `c${sent.length}-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }, finish_reason: 'tool_calls', usage: { total_tokens: 1 } };
  };
  return sent;
}

test('corrections are recognised, ordinary messages are not', () => {
  for (const s of ["that's wrong", 'No, the button is still blue', 'it still doesnt work', 'It still does not work on Windows', 'still broken']) {
    assert.equal(lessons.isCorrection(s.replace('doesnt', "doesn't")), true, s);
  }
  for (const s of ['now add a dark mode', 'notice the header', 'what is wrong with this code?']) assert.equal(lessons.isCorrection(s), false, s);
});

test('a failed command followed by a different working one becomes a lesson', () => {
  const r = new lessons.RunLessons();
  r.note('shell', { command: 'pytest -q' }, false, "'pytest' is not recognized");
  r.note('read_file', { path: 'x' }, true, '');
  r.note('shell', { command: 'python -m pytest -q' }, true, '');
  assert.equal(r.found.length, 1);
  assert.match(r.found[0].problem, /pytest -q.*failed.*not recognized/);
  assert.match(r.found[0].fix, /python -m pytest -q/);
  const same = new lessons.RunLessons();
  same.note('shell', { command: 'npm test' }, false, 'exit 1');
  same.note('shell', { command: 'npm test' }, true, '');
  assert.equal(same.found.length, 0, 'the code was fixed, not the command');
});

test('lessons are kept per project and matched to similar tasks', () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-lessons-a-'));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-lessons-b-'));
  lessons.record({ project: a, source: 'tool', tool: 'shell', task: 'run the python tests', problem: '`pytest` failed.', fix: '`python -m pytest`' });
  assert.equal(lessons.relevant(a, 'run the tests for the python package').length, 1);
  assert.equal(lessons.relevant(a, 'change the logo colour').length, 0);
  assert.equal(lessons.relevant(b, 'run the python tests').length, 0, 'another folder');
  const again = lessons.record({ project: a, source: 'tool', tool: 'shell', task: 'run the python tests', problem: '`pytest` failed.', fix: '`python -m pytest`' });
  assert.equal(again.count, 2, 'the same lesson is counted, not duplicated');
  assert.match(lessons.guide(lessons.relevant(a, 'python tests')), /What worked: `python -m pytest`/);
  lessons.remove(again.id);
  assert.equal(lessons.list(a).length, 0);
  fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true });
});

test('a run saves its lesson and the next similar run sees it', async t => {
  const { agent, project } = setup(t);
  script(agent, [
    [['shell', { command: 'definitely-not-a-real-command-xyz --run' }]],
    [['shell', { command: 'node -e "0"' }]],
    'Tests ran.',
  ]);
  await agent.run('run the project tests');
  const saved = lessons.list(project);
  assert.equal(saved.length, 1);
  assert.match(saved[0].fix, /node -e/);

  const sent = script(agent, ['ok']);
  await agent.run('run the project tests again please');
  assert.match(sent[0][0].content, /# Lessons from earlier mistakes in this project/);
  assert.match(sent[0][0].content, /definitely-not-a-real-command-xyz/);
  assert.doesNotMatch(agent.history[0].content, /# Lessons from earlier mistakes/, 'stripped between turns');
});

test('"that is wrong" turns the previous request into a lesson', async t => {
  const { agent, project } = setup(t);
  script(agent, ['Changed the header to blue.']);
  await agent.run('make the header blue');
  script(agent, ['Fixed.']);
  await agent.run("that's wrong, it should be the footer");
  const saved = lessons.list(project);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].task, 'make the header blue');
  assert.match(saved[0].problem, /the result was wrong/);
});
