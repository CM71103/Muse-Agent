'use strict';
// memory-multilingual.test.js - the optional multilingual memory model:
// downloaded on request, verified by checksum, and used for recall across
// languages. The recall test runs when MUSE_TEST_ME5_DIR points at the
// model files; the rest needs no network and no model.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-me5-'));
process.env.MUSE_HOME = home;
const local = require('../../memory/adapters/local-embed');
const { MemoryLayer } = require('../../memory/layer');
const ID = 'multilingual-e5-small';
const fixture = process.env.MUSE_TEST_ME5_DIR;

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('a download that does not match its checksum installs nothing', async () => {
  const fetchImpl = async () => ({ ok: true, body: (async function* () { yield Buffer.from('not the model'); })() });
  await assert.rejects(local.downloadModel(ID, { fetchImpl }), /checksum/);
  assert.equal(local.available(ID), false);
  const dir = path.join(home, 'models', ID);
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.part') || f.endsWith('.onnx')) : [], []);
});

test('the bundled model is used until the multilingual one is installed', { skip: !local.available() }, () => {
  assert.equal(local.selectedModel({ embed_local_model: ID }), 'bge-small-en-v1.5');
  assert.equal(local.selectedModel({}), 'bge-small-en-v1.5');
  assert.equal(local.selectedModel({ embed_local_model: 'no-such-model' }), 'bge-small-en-v1.5');
  assert.deepEqual(local.listModels().map(m => m.id), ['bge-small-en-v1.5', ID]);
});

test('with the multilingual model, a question in one language recalls a note in another', { skip: !fixture }, async (t) => {
  const dir = path.join(home, 'models', ID);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(fixture)) fs.copyFileSync(path.join(fixture, f), path.join(dir, f));
  assert.equal(local.selectedModel({ embed_local_model: ID }), ID);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-me5-data-'));
  const mem = new MemoryLayer({
    llm: { base_url: 'http://127.0.0.1:9/v1', api_key: '', api_key_env: 'MUSE_TEST_KEY_UNUSED' },
    memory: { enabled: true, budget_tokens: 1200, score_cutoff: 0.2, project_id_strategy: 'manual', embed_local_model: ID },
  }, { dataDir: data, projectId: 'me5' });
  t.after(() => { mem.close(); fs.rmSync(data, { recursive: true, force: true }); });
  assert.equal(mem.emb.model, ID);
  await mem.ingest([
    { source_event_id: 'a', text: 'मुझे मूंगफली से एलर्जी है।', provenance: 'tool' },
    { source_event_id: 'b', text: 'Tests run with node --test.', provenance: 'tool' },
    { source_event_id: 'c', text: 'నేను హైదరాబాద్‌లో నివసిస్తున్నాను.', provenance: 'tool' },
  ]);
  assert.equal((await mem.embedPending()).embedded, 3);
  const food = await mem.requestContext('what food should I avoid?', { contextLimit: 100000, otherInputTokens: 0, outputReserve: 256 });
  assert.equal(food.records[0].text, 'मुझे मूंगफली से एलर्जी है।');
  const home2 = await mem.requestContext('where do I live?', { contextLimit: 100000, otherInputTokens: 0, outputReserve: 256 });
  assert.equal(home2.records[0].text, 'నేను హైదరాబాద్‌లో నివసిస్తున్నాను.');
});
