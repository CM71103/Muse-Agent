'use strict';
// memory/adapters/local-embed.js — embedding models that run on this computer.
//
// A fresh install has no embedding API key, and without embeddings the memory
// layer serves nothing. Two models run on the CPU, in process: free, offline,
// no rate limit. Same contract as embeddings.js embed():
// { vectors: [{id, vector, model}], model, dims, usage }.
//
//  - bge-small-en-v1.5 (English, ~34 MB) ships inside the installer
//    (scripts/fetch-embed-model.mts) and is the default.
//  - multilingual-e5-small (about 100 languages, ~135 MB) is downloaded on
//    request from Settings into <config>/models, pinned by revision and sha256.
//
// Inputs past 512 tokens are cut (the position limit), keeping the final
// special token. Vectors are unit length.

const fs = require('fs');
const path = require('path');

const MAX_TOKENS = 512;
const BATCH = 16;

// simFloor: raw cosine where unrelated text sits for this model, measured on
// mixed-topic pairs. layer.js rescales from it so score_cutoff means the same
// for every model. E5 scores everything high and close together (unrelated
// pairs median 0.775, weakest real cross-language match 0.813); a new memory
// needs about 0.35 after rescaling to clear score_cutoff, which puts its floor
// at 0.71. pooling: how token vectors become one vector.
const MODELS = {
  'bge-small-en-v1.5': {
    label: 'English', bundled: true, sizeMB: 34, dims: 384, pooling: 'cls', query: '', passage: '', simFloor: 0.45,
  },
  'multilingual-e5-small': {
    label: 'Many languages', bundled: false, sizeMB: 135, dims: 384, pooling: 'mean', query: 'query: ', passage: 'passage: ', simFloor: 0.71,
    repo: 'Xenova/multilingual-e5-small',
    revision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78',
    license: 'MIT (intfloat/multilingual-e5-small)',
    files: {
      'onnx/model_quantized.onnx': 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193',
      'tokenizer.json': '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39',
      'tokenizer_config.json': 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b',
      'config.json': 'cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1',
    },
  },
};
const DEFAULT_MODEL = 'bge-small-en-v1.5';
const LOCAL_MODEL = DEFAULT_MODEL;      // kept for callers that predate the registry
const LOCAL_DIMS = MODELS[DEFAULT_MODEL].dims;

function userModelsDir() {
  const { configDir } = require('../../harness/config');
  return path.join(configDir(), 'models');
}

function modelDir(id = DEFAULT_MODEL) {
  if (!MODELS[id]) return null;
  const candidates = [
    id === DEFAULT_MODEL ? process.env.MUSE_EMBED_MODEL_DIR : null,
    typeof process.resourcesPath === 'string' ? path.join(process.resourcesPath, 'models', id) : null,
    path.join(__dirname, '..', '..', '..', 'models', id),
    path.join(userModelsDir(), id),
  ].filter(Boolean);
  return candidates.find(dir => fs.existsSync(path.join(dir, 'model_quantized.onnx')) && fs.existsSync(path.join(dir, 'tokenizer.json'))) || null;
}

function available(id = DEFAULT_MODEL) { return !!modelDir(id); }

// The model memory asked for, if it is on disk; otherwise the bundled one.
function selectedModel(memoryCfg = {}) {
  const want = String((memoryCfg && memoryCfg.embed_local_model) || DEFAULT_MODEL);
  if (MODELS[want] && available(want)) return want;
  return available(DEFAULT_MODEL) ? DEFAULT_MODEL : null;
}

// The one rule for which embedder serves memory: a local model unless the
// user points memory at an endpoint (embed_base_url) or asks for "remote".
function usesLocal(memoryCfg = {}) {
  const m = memoryCfg || {};
  const provider = String(m.embed_provider || (m.embed_base_url ? 'remote' : 'local')).toLowerCase();
  return provider === 'local' && !!selectedModel(m);
}

function modelInfo(id) { return MODELS[id] || null; }

function listModels() {
  return Object.entries(MODELS).map(([id, m]) => ({ id, label: m.label, sizeMB: m.sizeMB, bundled: m.bundled, installed: available(id) }));
}

const runtimes = new Map();
function load(id) {
  if (!runtimes.has(id)) {
    const loading = (async () => {
      const dir = modelDir(id);
      if (!dir) throw new Error(`embedding model ${id} not found on this computer`);
      const ort = require('onnxruntime-node');
      const { Tokenizer } = require('@huggingface/tokenizers');
      const json = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const tokenizer = new Tokenizer(json('tokenizer.json'), json('tokenizer_config.json'));
      // Two threads: memory embedding runs beside the chat, not instead of it.
      const session = await ort.InferenceSession.create(path.join(dir, 'model_quantized.onnx'), {
        executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1, graphOptimizationLevel: 'all',
      });
      return { ort, tokenizer, session, spec: MODELS[id] };
    })();
    loading.catch(() => { runtimes.delete(id); });   // a failed load may be retried later
    runtimes.set(id, loading);
  }
  return runtimes.get(id);
}

function tokenize(tokenizer, text) {
  const ids = tokenizer.encode(String(text)).ids;
  if (ids.length <= MAX_TOKENS) return ids;
  return [...ids.slice(0, MAX_TOKENS - 1), ids[ids.length - 1]];
}

async function embedBatch({ ort, tokenizer, session, spec }, texts) {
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
  const vectors = rows.map((r, i) => {
    const base = i * width * dims;
    let v;
    if (spec.pooling === 'mean') {
      // average over the real tokens only, not the padding
      v = new Array(dims).fill(0);
      for (let j = 0; j < r.length; j++) for (let k = 0; k < dims; k++) v[k] += data[base + j * dims + k];
      for (let k = 0; k < dims; k++) v[k] /= r.length;
    } else {
      v = Array.from(data.subarray(base, base + dims));   // token 0 = [CLS]
    }
    let s = 0; for (const x of v) s += x * x;
    const len = Math.sqrt(s) || 1;
    return v.map(x => x / len);
  });
  return { vectors, tokens: rows.reduce((a, r) => a + r.length, 0) };
}

// opts.kind: 'query' for a question, anything else for stored text. Models
// trained with prefixes (E5) need them; BGE has none.
async function localEmbed(cfg, texts, opts = {}) {
  const id = (cfg && cfg.local && cfg.model && MODELS[cfg.model]) ? cfg.model : DEFAULT_MODEL;
  const spec = MODELS[id];
  if (!texts || texts.length === 0) return { vectors: [], model: id, dims: spec.dims, usage: { total_tokens: 0 } };
  const runtime = await load(id);
  const prefix = opts.kind === 'query' ? spec.query : spec.passage;
  const vectors = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const chunk = texts.slice(i, i + BATCH);
    const r = await embedBatch(runtime, chunk.map(t => prefix + t));
    r.vectors.forEach((vector, j) => vectors.push({ id: chunk[j], vector, model: id }));
  }
  // Free and local: nothing to count against the daily provider cap.
  return { vectors, model: id, dims: spec.dims, usage: { total_tokens: 0 } };
}

// Download a model that does not ship with the installer, verifying every
// file against its pinned sha256 before it is used. onProgress(bytes, total).
async function downloadModel(id, { onProgress, fetchImpl = fetch, signal } = {}) {
  const spec = MODELS[id];
  if (!spec || spec.bundled) throw new Error(`${id} is not a downloadable model`);
  const crypto = require('crypto');
  const dir = path.join(userModelsDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const total = spec.sizeMB * 1024 * 1024;
  let done = 0;
  const files = Object.entries(spec.files).sort(([a], [b]) => Number(a.endsWith('.onnx')) - Number(b.endsWith('.onnx')));
  for (const [remote, digest] of files) {
    const file = path.join(dir, path.basename(remote));
    if (fs.existsSync(file) && sha(file) === digest) { done += fs.statSync(file).size; onProgress && onProgress(done, total); continue; }
    const url = `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${remote}`;
    const res = await fetchImpl(url, { signal });
    if (!res.ok || !res.body) throw new Error(`download failed (HTTP ${res.status}) for ${path.basename(remote)}`);
    const tmp = `${file}.part`;
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(tmp);
    try {
      for await (const chunk of res.body) {
        const buf = Buffer.from(chunk);
        hash.update(buf);
        if (!out.write(buf)) await new Promise(r => out.once('drain', r));
        done += buf.length;
        onProgress && onProgress(done, total);
      }
      await new Promise((resolve, reject) => out.end(err => (err ? reject(err) : resolve())));
    } catch (err) {
      out.destroy(); fs.rmSync(tmp, { force: true }); throw err;
    }
    const got = hash.digest('hex');
    if (got !== digest) { fs.rmSync(tmp, { force: true }); throw new Error(`${path.basename(remote)} did not match its checksum; nothing was installed`); }
    fs.renameSync(tmp, file);
  }
  // The ONNX file is the marker modelDir() looks for, so it is renamed last.
  return { ok: true, id, dir };
}

module.exports = {
  localEmbed, available, usesLocal, selectedModel, modelDir, modelInfo, listModels, downloadModel,
  MODELS, DEFAULT_MODEL, LOCAL_MODEL, LOCAL_DIMS,
};
