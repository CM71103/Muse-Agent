import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const free = require('../free-providers.js');

test('every free provider is an HTTPS endpoint with a key page and no key of its own', () => {
  assert.ok(free.FREE_PROVIDERS.length >= 5);
  for (const p of free.FREE_PROVIDERS) {
    assert.match(p.base_url, /^https:\/\/[^/]+\//, p.id);
    assert.match(p.key_url, /^https:\/\//, p.id);
    assert.ok(p.note && p.prefer.length, p.id);
    assert.equal(Object.keys(p).some(k => /key$/i.test(k) && k !== 'key_url'), false, p.id);
  }
  const listed = free.publicList();
  assert.deepEqual(Object.keys(listed[0]).sort(), ['base_url', 'id', 'key_url', 'label', 'note']);
});

test('providerFor matches the base URL with or without a trailing slash', () => {
  assert.equal(free.providerFor('https://api.groq.com/openai/v1/').id, 'groq');
  assert.equal(free.providerFor('HTTPS://API.GROQ.COM/openai/v1').id, 'groq');
  assert.equal(free.providerFor('https://api.example.com/v1'), null);
});

test('OpenRouter keeps only free chat models and suggests a strong one', () => {
  const p = free.providerFor('https://openrouter.ai/api/v1');
  const { models, preferred } = free.pickModels(p, ['openai/gpt-4o', 'openai/gpt-oss-120b:free', 'meta-llama/llama-3.3-70b-instruct:free', 'some/embed-model:free']);
  assert.deepEqual(models.sort(), ['meta-llama/llama-3.3-70b-instruct:free', 'openai/gpt-oss-120b:free']);
  assert.equal(preferred, 'openai/gpt-oss-120b:free');
});

test('Gemini ids lose the models/ prefix, drop non-chat models, and the newest Flash wins', () => {
  const p = free.providerFor('https://generativelanguage.googleapis.com/v1beta/openai');
  const { models, preferred } = free.pickModels(p, ['models/gemini-2.5-flash', 'models/gemini-3-flash', 'models/gemini-3-flash-lite', 'models/text-embedding-004', 'models/gemini-2.5-flash-preview-tts']);
  assert.ok(!models.some(id => id.startsWith('models/') || /embed|tts/.test(id)));
  assert.equal(preferred, 'gemini-3-flash');
});

test('with no preferred match the first chat model is suggested, and an empty list suggests nothing', () => {
  const p = free.providerFor('https://api.cerebras.ai/v1');
  assert.equal(free.pickModels(p, ['zeta-1']).preferred, 'zeta-1');
  assert.deepEqual(free.pickModels(p, []), { models: [], preferred: '' });
});
