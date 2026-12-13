'use strict';
// local-models.js - find model servers already running on this computer, so a
// new user can chat without an API key. Only loopback addresses are probed.

const SERVERS = [
  { id: 'ollama', label: 'Ollama', base_url: 'http://127.0.0.1:11434/v1' },
  { id: 'lmstudio', label: 'LM Studio', base_url: 'http://127.0.0.1:1234/v1' },
  { id: 'llamacpp', label: 'llama.cpp server', base_url: 'http://127.0.0.1:8080/v1' },
];

// Embedding and reranking models are listed by the same endpoint but cannot chat.
const NOT_CHAT = /(^|[-_/:])(embed\w*|bge|e5|gte|rerank\w*|minilm)([-_/:.]|$)/i;

function chatModels(ids) {
  return ids.filter(id => typeof id === 'string' && id && !NOT_CHAT.test(id));
}

async function probe(server, fetchImpl, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${server.base_url}/models`, { signal: ac.signal });
    if (!res.ok) return null;
    const body = await res.json();
    const ids = Array.isArray(body && body.data) ? body.data.map(m => m && m.id) : [];
    const models = chatModels(ids).slice(0, 100);
    return models.length ? { ...server, models } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function detectLocalModels({ fetchImpl = fetch, timeoutMs = 900, servers = SERVERS } = {}) {
  const found = await Promise.all(servers.map(s => probe(s, fetchImpl, timeoutMs)));
  return found.filter(Boolean);
}

module.exports = { detectLocalModels, chatModels, SERVERS };
