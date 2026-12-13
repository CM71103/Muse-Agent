'use strict';
// memory-local-embed.test.js — a fresh install's memory works with no
// embedding endpoint and no key: the built-in model (BGE-small, shipped in
// models/ by scripts/fetch-embed-model.mts) embeds and recalls locally.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const local = require('../../memory/adapters/local-embed');
const policy = require('../../memory/core/policy');
const { MemoryLayer } = require('../../memory/layer');

const haveModel = local.available();

test('the built-in model is chosen unless memory points at an endpoint', { skip: !haveModel }, () => {
  assert.equal(local.usesLocal({}), true);
  assert.equal(local.usesLocal({ embed_model: 'text-embedding-3-small' }), true, 'a model name alone has no endpoint to call');
  assert.equal(local.usesLocal({ embed_base_url: 'https://api.openai.com/v1' }), false);
  assert.equal(local.usesLocal({ embed_provider: 'remote' }), false);
  assert.equal(local.usesLocal({ embed_base_url: 'https://x/v1', embed_provider: 'local' }), true);
});

test('adaptive memory features are on unless explicitly turned off', () => {
  assert.deepEqual(policy.flagsFrom({}), { adaptive_ranking: true, adaptive_budget: true, query_clustering: true });
  assert.equal(policy.flagsFrom({ adaptive_budget: false }).adaptive_budget, false);
});

test('local vectors are unit length, 384 wide, and rank the related note first', { skip: !haveModel }, async () => {
  const notes = ['Use bun instead of npm for installs.', 'I am allergic to peanuts.', 'The API key lives in the OS vault.'];
  const r = await local.localEmbed({}, notes);
  assert.equal(r.dims, 384);
  assert.equal(r.usage.total_tokens, 0, 'free: nothing counts against the provider cap');
  for (const v of r.vectors) assert.ok(Math.abs(Math.hypot(...v.vector) - 1) < 1e-4);
  const q = (await local.localEmbed({}, ['what food can I not eat?'])).vectors[0].vector;
  const { cosine } = require('../../memory/adapters/embeddings');
  const sims = r.vectors.map(v => cosine(q, v.vector));
  assert.equal(sims.indexOf(Math.max(...sims)), 1);
});

test('a layer with no embedding settings stores and recalls with the built-in model', { skip: !haveModel }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-local-mem-'));
  const mem = new MemoryLayer({
    llm: { base_url: 'http://127.0.0.1:9/v1', api_key: '', api_key_env: 'MUSE_TEST_KEY_UNUSED' },
    memory: { enabled: true, budget_tokens: 1200, score_cutoff: 0.2, project_id_strategy: 'manual', daily_token_cap: 1 },
  }, { dataDir: dir, projectId: 'local-test' });
  t.after(() => { mem.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(mem.emb.local, true);
  assert.equal(mem.emb.model, 'bge-small-en-v1.5');
  assert.deepEqual(mem.flags, { adaptive_ranking: true, adaptive_budget: true, query_clustering: true });
  const notes = ['The deploy pipeline runs on GitHub Actions.', 'My favourite colour is green.', 'Tests run with node --test.'];
  await mem.ingest(notes.map((text, i) => ({ source_event_id: `n${i}`, text, provenance: 'tool' })));
  const res = await mem.embedPending();
  assert.equal(res.embedded, 3, 'a spent daily cap does not stop the free local model');
  const ctx = await mem.requestContext('how are the tests run?', { contextLimit: 100000, otherInputTokens: 0, outputReserve: 256 });
  assert.ok(ctx.payload.includes('node --test'), ctx.payload);
  assert.ok(!ctx.payload.includes('favourite colour'), 'an unrelated note stays below the calibrated cutoff');
});

test('re-indexing reaches every project and embeds rows still waiting', { skip: !haveModel }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-local-reindex-'));
  const mem = new MemoryLayer({
    llm: { base_url: 'http://127.0.0.1:9/v1', api_key: '', api_key_env: 'MUSE_TEST_KEY_UNUSED' },
    memory: { enabled: true, budget_tokens: 1200, score_cutoff: 0.2, project_id_strategy: 'manual' },
  }, { dataDir: dir, projectId: 'open-project' });
  t.after(() => { mem.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await mem.ingest([{ source_event_id: 'a', text: 'Builds use bun.', provenance: 'tool' }]);
  // A project that is not open, embedded earlier by a hosted model.
  const now = new Date().toISOString();
  mem.store.insertMemory({ id: 'old-1', project_id: 'other-project', source_event_id: 'o1', type: 'fact', text: 'Deploys go through GitHub Actions.',
    status: 'active', embedding: new Array(1024).fill(0.01), model_pin: '@cf/qwen/qwen3-embedding-0.6b', dims: 1024, generation: 'v1', created_at: now, updated_at: now });
  const r = await mem.reindexAllProjects();
  assert.equal(r.projects, 2);
  assert.equal(r.reindexed, 1, 'the other project\'s row is re-pinned');
  assert.equal(r.embedded, 2, 'the open project\'s waiting row is embedded without a chat turn');
  for (const pid of ['open-project', 'other-project']) {
    for (const m of mem.store.listMemories(pid)) {
      assert.equal(m.status, 'active');
      assert.equal(m.model_pin, 'bge-small-en-v1.5');
    }
  }
});

test('an edit supersedes the old memory, and the last turn explains what it used', { skip: !haveModel }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-local-edit-'));
  const mem = new MemoryLayer({
    llm: { base_url: 'http://127.0.0.1:9/v1', api_key: '', api_key_env: 'MUSE_TEST_KEY_UNUSED' },
    memory: { enabled: true, budget_tokens: 1200, score_cutoff: 0.2, project_id_strategy: 'manual' },
  }, { dataDir: dir, projectId: 'edit-test' });
  t.after(() => { mem.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const [{ id }] = await mem.ingest([{ source_event_id: 'e1', text: 'Tests run with jest.', provenance: 'tool' }]);
  await mem.embedPending();
  const edited = await mem.editMemory(id, 'Tests run with node --test.');
  assert.equal(edited.ok, true);
  assert.equal(edited.status, 'active', 'the correction is embedded straight away');
  assert.equal(mem.store.getMemory(id).status, 'superseded');
  assert.equal(mem.store.getMemory(edited.id).provenance, 'user');

  const ctx = await mem.requestContext('how are the tests run?', { contextLimit: 100000, otherInputTokens: 0, outputReserve: 256 });
  mem.commitPrepared(ctx);
  const why = mem.explainTurn(mem.latestRecallTurnId());
  assert.equal(why.ok, true);
  assert.equal(why.question, 'how are the tests run?');
  const rec = why.records.find(r => r.id === edited.id);
  assert.ok(rec, JSON.stringify(why.records));
  assert.equal(rec.text, 'Tests run with node --test.');
  assert.ok(rec.match > 0 && rec.match <= 1);
  assert.ok(!why.records.some(r => r.id === id), 'the superseded text is never recalled');
});
