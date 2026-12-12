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
