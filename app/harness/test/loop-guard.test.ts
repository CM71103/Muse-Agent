'use strict';
// loop-guard.test.ts - the checks that keep a long run on track: repeated
// failing calls, explaining instead of fixing, unrequested notes files, and the
// clean stop before the step limit.

import type { TestContext } from 'node:test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-loopguard-home-'));
process.env.MUSE_HOME = home;
process.env.MUSE_PERSONAL_DIR = home;
const guard = require('../loop-guard');
const { Agent } = require('../agent');
const { DEFAULTS } = require('../config');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

function setup(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-loopguard-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cfg = structuredClone(DEFAULTS);
  cfg.sentinel.mode = 'auto';
  cfg.sentinel.deny_rules = [];
  cfg.memory.enabled = false;
  const agent = new Agent(cfg, { approver: async () => true });
  agent.setProjectScope(directory);
  agent._sessionDir = directory;
  const events: any[] = [];
  agent.events = (e: any) => events.push(e);
  return { agent, project: directory, events };
}

// A scripted model: each reply is either text or a list of [name, args] calls.
function script(agent: any, replies: any[]) {
  const sent: any[] = [];
  agent.llm.chat = async (messages: any) => {
    sent.push(structuredClone(messages));
    const next = replies.shift();
    if (next === undefined) return { message: { role: 'assistant', content: 'done' }, finish_reason: 'stop', usage: { total_tokens: 1 } };
    if (typeof next === 'string') return { message: { role: 'assistant', content: next }, finish_reason: 'stop', usage: { total_tokens: 1 } };
    return {
      message: { role: 'assistant', content: '', tool_calls: next.map(([name, args]: any, i: number) => ({ id: `c${sent.length}-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) },
      finish_reason: 'tool_calls', usage: { total_tokens: 1 },
    };
  };
  return sent;
}

test('call signatures ignore key order', () => {
  assert.equal(guard.callSignature('grep', { a: 1, b: { y: 2, x: 1 } }), guard.callSignature('grep', { b: { x: 1, y: 2 }, a: 1 }));
  assert.notEqual(guard.callSignature('grep', { a: 1 }), guard.callSignature('grep', { a: 2 }));
});

test('the third identical failing call is not run; a success clears the count', () => {
  const g = new guard.RunGuard();
  const sig = guard.callSignature('shell', { command: 'npm tset' });
  assert.equal(g.blockRepeat(sig), '');
  g.noteResult(sig, false);
  assert.equal(g.blockRepeat(sig), '');
  g.noteResult(sig, false);
  assert.match(g.blockRepeat(sig), /already failed 2 times/);
  g.noteResult(sig, true);
  assert.equal(g.blockRepeat(sig), '');
});

test('notes files are refused only when new and not asked for', () => {
  assert.match(guard.unrequestedNotesFile('/p/SUMMARY.md', 'fix the login bug', false), /notes or summary file/);
  assert.match(guard.unrequestedNotesFile('/p/fix-summary.md', 'fix the login bug', false), /notes or summary/);
  assert.equal(guard.unrequestedNotesFile('/p/SUMMARY.md', 'fix the login bug', true), '', 'existing file');
  assert.equal(guard.unrequestedNotesFile('/p/NOTES.md', 'write release notes for 1.2', false), '', 'asked for');
  assert.equal(guard.unrequestedNotesFile('/p/src/app.ts', 'fix the login bug', false), '', 'real code');
});

test('explaining an error is told apart from asking a question', () => {
  assert.equal(guard.explainsInsteadOfFixing('The build failed because of a missing module. You can fix this by running npm install.'), true);
  assert.equal(guard.explainsInsteadOfFixing('The build failed because a module is missing. Should I install it?'), false);
  assert.equal(guard.explainsInsteadOfFixing('All tests pass now.'), false);
});

test('a run stops sending the same failing command after two tries', async t => {
  const { agent, events } = setup(t);
  const bad = ['shell', { command: 'definitely-not-a-real-command-xyz' }];
  const sent = script(agent, [[bad], [bad], [bad], 'I could not run it.']);
  await agent.run('run the thing');
  const results = events.filter(e => e.type === 'tool_result');
  assert.equal(results.length, 3);
  assert.match(String(results[2].result.error), /already failed 2 times/);
  assert.equal(sent.length, 4);
});

test('a reply that hands the fix back after a failure gets one nudge', async t => {
  const { agent, events } = setup(t);
  const sent = script(agent, [
    [['shell', { command: 'definitely-not-a-real-command-xyz' }]],
    'The command failed. You can fix this by installing the tool manually.',
    'Still failing. You need to install it manually.',
  ]);
  const r = await agent.run('run the thing');
  assert.equal(sent.length, 3, 'one extra model call, not more');
  assert.ok(sent[2].some((m: any) => m.role === 'user' && /explains the problem instead of solving it/.test(String(m.content))));
  assert.match(r.text, /Still failing/);
  assert.ok(events.some(e => e.type === 'info' && /only explained it/.test(e.text)));
});

test('write_file refuses a notes file the user did not ask for', async t => {
  const { agent, project } = setup(t);
  script(agent, [[['write_file', { path: 'SUMMARY.md', content: 'what I did' }]], 'done']);
  await agent.run('rename the helper function');
  assert.equal(fs.existsSync(path.join(project, 'SUMMARY.md')), false);
});

test('three steps before the limit the run is asked to finish cleanly', async t => {
  const { agent, project } = setup(t);
  agent.maxTurns = 8;
  fs.writeFileSync(path.join(project, 'a.txt'), 'x');
  const reads = Array.from({ length: 8 }, (_, i) => [['grep', { pattern: `n${i}`, path: '.' }]]);
  const sent = script(agent, reads);
  await agent.run('look around');
  const notes = sent.flat().filter((m: any) => m.role === 'user' && /steps are left in this run/.test(String(m.content)));
  assert.ok(notes.length >= 1);
});
