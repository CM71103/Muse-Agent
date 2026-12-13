'use strict';
// voice-rules.test.js - the learned style rules can be listed and removed,
// and a removed rule stays removed when the style is learned again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-voice-rules-'));
process.env.MUSE_HOME = home;
const voice = require('../voice');

function writeReport(n) {
  const features = voice.analyze(Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: i % 2 ? 'Run `npm test`.\n\n```sh\nnpm test\n```' : 'how do i test' })));
  fs.writeFileSync(path.join(home, 'voice.json'), JSON.stringify({ messages: n, features, liked: { count: 0, rules: [] } }));
}

test('rules are listed with their source, and a removed one survives relearning', (t) => {
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeReport(30);
  voice.composeGuide();
  const before = voice.rules().rules;
  assert.ok(before.length >= 2, JSON.stringify(before));
  assert.ok(before.every(r => r.source === 'chats'));
  const target = before[0].text;
  assert.match(target, /30 messages/, 'the first rule carries a count that changes on relearn');

  const after = voice.removeRule(target);
  assert.equal(after.removed, 1);
  assert.ok(!after.rules.some(r => r.text === target));
  assert.ok(!fs.readFileSync(path.join(home, 'voice.md'), 'utf8').includes(target));

  writeReport(40);   // relearned: same rule, new count
  voice.composeGuide();
  assert.ok(!voice.rules().rules.some(r => /analyzed locally/.test(r.text)), 'still removed with a different count');

  const restored = voice.restoreRules();
  assert.equal(restored.removed, 0);
  assert.ok(restored.rules.some(r => /40 messages/.test(r.text)));
});
