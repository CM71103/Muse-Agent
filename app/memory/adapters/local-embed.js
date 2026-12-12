'use strict';
// memory/adapters/local-embed.js — the built-in embedding model.
//
// A fresh install has no embedding API key, and without embeddings the memory
// layer serves nothing. This runs BGE-small-en-v1.5 (int8 ONNX, 384 dims,
// shipped in resources/models by scripts/fetch-embed-model.mts) on the CPU,
// in process: free, offline, no rate limit. Same contract as embeddings.js
// embed(): { vectors: [{id, vector, model}], model, dims, usage }.
//
// BGE pools on the [CLS] token and expects unit-length vectors; inputs past
// 512 tokens are cut (the model's position limit), keeping [SEP] last.

const fs = require('fs');
const path = require('path');

const LOCAL_MODEL = 'bge-small-en-v1.5';
const LOCAL_DIMS = 384;
const MAX_TOKENS = 512;
const BATCH = 16;

function modelDir() {
  const candidates = [
    process.env.MUSE_EMBED_MODEL_DIR,
    typeof process.resourcesPath === 'string' ? path.join(process.resourcesPath, 'models', LOCAL_MODEL) : null,
    path.join(__dirname, '..', '..', '..', 'models', LOCAL_MODEL),
  ].filter(Boolean);
  return candidates.find(dir => fs.existsSync(path.join(dir, 'model_quantized.onnx'))) || null;
}

function available() { return !!modelDir(); }

// The one rule for which embedder serves memory: the built-in model unless the
// user points memory at an endpoint (embed_base_url) or asks for "remote".
function usesLocal(memoryCfg = {}) {
  const m = memoryCfg || {};
  const provider = String(m.embed_provider || (m.embed_base_url ? 'remote' : 'local')).toLowerCase();
  return provider === 'local' && available();
}

let loading = null;
function load() {
  if (!loading) {
    loading = (async () => {
      const dir = modelDir();
      if (!dir) throw new Error(`built-in embedding model not found (expected models/${LOCAL_MODEL}; run node scripts/fetch-embed-model.mts)`);
      const ort = require('onnxruntime-node');
      const { Tokenizer } = require('@huggingface/tokenizers');
      const json = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const tokenizer = new Tokenizer(json('tokenizer.json'), json('tokenizer_config.json'));
      // Two threads: memory embedding runs beside the chat, not instead of it.
      const session = await ort.InferenceSession.create(path.join(dir, 'model_quantized.onnx'), {
        executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1, graphOptimizationLevel: 'all',
      });
      return { ort, tokenizer, session };
    })();
    loading.catch(() => { loading = null; });   // a failed load may be retried later
  }
  return loading;
}

function tokenize(tokenizer, text) {
  const ids = tokenizer.encode(String(text)).ids;
  if (ids.length <= MAX_TOKENS) return ids;
  return [...ids.slice(0, MAX_TOKENS - 1), ids[ids.length - 1]];
}

async function embedBatch({ ort, tokenizer, session }, texts) {
  const rows = texts.map(t => tokenize(tokenizer, t));
  const width = Math.max(...rows.map(r => r.length));
  const n = rows.length;
  const ids = new BigInt64Array(n * width);
  const mask = new BigInt64Array(n * width);
  rows.forEach((r, i) => r.forEach((id, j) => { ids[i * width + j] = BigInt(id); mask[i * width + j] = 1n; }));
  const feeds = {
    input_ids: new ort.Tensor('int64', ids, [n, width]),
    attention_mask: new ort.Tensor('int64', mask, [n, width]),
  };
  if (session.inputNames.includes('token_type_ids')) feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(n * width), [n, width]);
  const out = await session.run(feeds);
  const hidden = out.last_hidden_state || out[session.outputNames[0]];
  const dims = hidden.dims[2];
  const data = hidden.data;
  const vectors = rows.map((_, i) => {
    const start = i * width * dims;               // token 0 = [CLS]
    const v = Array.from(data.subarray(start, start + dims));
    let s = 0; for (const x of v) s += x * x;
    const len = Math.sqrt(s) || 1;
    return v.map(x => x / len);
  });
  return { vectors, tokens: rows.reduce((a, r) => a + r.length, 0) };
}

async function localEmbed(_cfg, texts) {
  if (!texts || texts.length === 0) return { vectors: [], model: LOCAL_MODEL, dims: LOCAL_DIMS, usage: { total_tokens: 0 } };
  const runtime = await load();
  const vectors = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const chunk = texts.slice(i, i + BATCH);
    const r = await embedBatch(runtime, chunk);
    r.vectors.forEach((vector, j) => vectors.push({ id: chunk[j], vector, model: LOCAL_MODEL }));
  }
  // Free and local: nothing to count against the daily provider cap.
  return { vectors, model: LOCAL_MODEL, dims: LOCAL_DIMS, usage: { total_tokens: 0 } };
}

module.exports = { localEmbed, available, usesLocal, modelDir, LOCAL_MODEL, LOCAL_DIMS };
