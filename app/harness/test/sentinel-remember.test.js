'use strict';
// "Allow for this session": an exact shell command the user allowed runs again
// without a prompt, and nothing else does.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Sentinel } = require('../sentinel');

const cfg = (mode = 'ask', deny = []) => ({ sentinel: { mode, deny_rules: deny, egress_allowlist: [] }, agent: { approval_timeout_s: 1 } });
const shell = command => ({ tool: 'shell', args: { command } });

test('a remembered command is allowed again, a different one still asks', () => {
  const s = new Sentinel(cfg());
  assert.equal(s.decide(shell('npm test')).decision, 'ask');
  assert.equal(s.remember(shell('npm test')), true);
  assert.equal(s.decide(shell('npm test')).decision, 'allow');
  assert.equal(s.decide(shell('npm test -- --watch')).decision, 'ask');
  assert.equal(s.decide({ tool: 'write_file', args: { path: 'a', content: '' } }).decision, 'ask');
});

test('high-risk commands and subagent requests are never remembered', () => {
  const s = new Sentinel(cfg());
  assert.equal(s.rememberKey(shell('rm -rf build')), null);
  assert.equal(s.remember(shell('rm -rf build')), false);
  assert.equal(s.remember({ ...shell('npm test'), subagent: true }), false);
  assert.equal(s.rememberKey({ tool: 'write_file', args: { path: 'x' } }), null);
});

test('deny rules and plan mode still win over a remembered command', () => {
  const s = new Sentinel(cfg('ask', ['*npm publish*']));
  s.remember(shell('npm publish'));
  assert.equal(s.decide(shell('npm publish')).decision, 'deny');
  const p = new Sentinel(cfg());
  p.remember(shell('npm test'));
  p.setMode('plan');
  assert.equal(p.decide(shell('npm test')).decision, 'deny');
});
