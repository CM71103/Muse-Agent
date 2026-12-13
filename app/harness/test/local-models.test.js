'use strict';
// local-models.test.js - first-run detection of model servers on this computer.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { detectLocalModels, chatModels, SERVERS } = require('../../main/local-models');

test('only loopback addresses are probed', () => {
  for (const s of SERVERS) assert.match(s.base_url, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
});

test('embedding and reranking models are not offered for chat', () => {
  assert.deepEqual(
    chatModels(['llama3.1:8b', 'nomic-embed-text:latest', 'bge-m3', 'qwen2.5-coder:7b', 'text-embedding-3-small', 'jina-reranker', 'all-minilm']),
    ['llama3.1:8b', 'qwen2.5-coder:7b'],
  );
});

test('a running server is reported with its chat models; a silent one is skipped', async () => {
  const fetchImpl = async (url) => {
    if (url.startsWith('http://127.0.0.1:11434/')) return { ok: true, json: async () => ({ data: [{ id: 'llama3.1:8b' }, { id: 'nomic-embed-text' }] }) };
    if (url.startsWith('http://127.0.0.1:1234/')) return { ok: false, json: async () => ({}) };
    throw new Error('ECONNREFUSED');
  };
  const found = await detectLocalModels({ fetchImpl });
  assert.equal(found.length, 1);
  assert.equal(found[0].label, 'Ollama');
  assert.deepEqual(found[0].models, ['llama3.1:8b']);
});

test('a server that hangs does not hold up detection', async () => {
  const fetchImpl = (_url, { signal }) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))));
  const t0 = Date.now();
  assert.deepEqual(await detectLocalModels({ fetchImpl, timeoutMs: 50 }), []);
  assert.ok(Date.now() - t0 < 1000);
});
