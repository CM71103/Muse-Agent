'use strict';
// free-providers.js - online model services with a free tier, offered to every
// new install next to the local servers in local-models.js. Muse ships no keys:
// each user signs up, gets their own free key and pastes it into Settings,
// where it is stored in the OS vault like any other key.
//
// Free tiers change often, so nothing here hard-codes a model id. After the
// key is in, Muse lists the service's live models, keeps the ones that can
// chat (and, on OpenRouter, only the free ones), and suggests the first that
// matches `prefer`; the user can pick any other.

const FREE_PROVIDERS = Object.freeze([
  {
    id: 'gemini', label: 'Google Gemini',
    base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    key_url: 'https://aistudio.google.com/apikey',
    note: 'Generous free tier, no card needed. Fast Flash models that handle tools well.',
    prefer: ['^gemini-[0-9.]+-flash$', '^gemini-[0-9.]+-flash(-latest)?$', 'gemini-.*flash(?!.*(lite|image|tts|live|audio))'],
  },
  {
    id: 'groq', label: 'Groq',
    base_url: 'https://api.groq.com/openai/v1',
    key_url: 'https://console.groq.com/keys',
    note: 'Very fast open models, about 1,000 requests a day free, no card needed.',
    prefer: ['gpt-oss-120b', 'llama-3\\.3-70b', 'qwen', 'gpt-oss-20b'],
  },
  {
    id: 'openrouter', label: 'OpenRouter',
    base_url: 'https://openrouter.ai/api/v1',
    key_url: 'https://openrouter.ai/settings/keys',
    note: 'Many models marked free. 50 requests a day, or 1,000 after a one-time $10 top-up.',
    only: ':free$',
    prefer: ['gpt-oss-120b', 'qwen3-coder', 'deepseek', 'llama-3\\.3-70b', 'gemini'],
  },
  {
    id: 'cerebras', label: 'Cerebras',
    base_url: 'https://api.cerebras.ai/v1',
    key_url: 'https://cloud.cerebras.ai',
    note: 'Fast open models on a free tier.',
    prefer: ['gpt-oss-120b', 'qwen-3', 'llama-3\\.3-70b', 'llama'],
  },
  {
    id: 'mistral', label: 'Mistral',
    base_url: 'https://api.mistral.ai/v1',
    key_url: 'https://console.mistral.ai/api-keys',
    note: 'Free Experiment plan with rate limits.',
    prefer: ['^mistral-medium-latest$', '^mistral-small-latest$', '^mistral-large-latest$'],
  },
  {
    id: 'nvidia', label: 'NVIDIA',
    base_url: 'https://integrate.api.nvidia.com/v1',
    key_url: 'https://build.nvidia.com',
    note: 'Free credits for many open models.',
    prefer: ['gpt-oss-120b', 'llama-3\\.3-70b', 'qwen3', 'deepseek'],
  },
]);

// Listed by the same endpoints but cannot hold a chat with tools.
const NOT_CHAT = /(embed|whisper|tts|speech|transcri|audio|rerank|guard|moderation|ocr|imagen|image-gen|veo|aqa|learnlm|retriev|-live\b)/i;

function trimBase(url) { return String(url || '').trim().replace(/\/+$/, '').toLowerCase(); }

function providerFor(baseUrl) {
  const base = trimBase(baseUrl);
  return FREE_PROVIDERS.find(p => trimBase(p.base_url) === base) || null;
}

// Gemini lists ids as "models/gemini-…"; its chat endpoint takes the bare id.
function cleanId(id) { return String(id || '').replace(/^models\//, ''); }

function pickModels(provider, ids) {
  let models = [...new Set((ids || []).map(cleanId).filter(Boolean))].filter(id => !NOT_CHAT.test(id));
  if (provider.only) { const only = new RegExp(provider.only, 'i'); models = models.filter(id => only.test(id)); }
  // Newest versions sort first, so "gemini-3-flash" wins over "gemini-2.5-flash".
  models.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  let preferred = '';
  for (const pattern of provider.prefer || []) {
    const re = new RegExp(pattern, 'i');
    preferred = models.find(id => re.test(id)) || '';
    if (preferred) break;
  }
  return { models, preferred: preferred || models[0] || '' };
}

// What the renderer needs to draw the choices; patterns stay in main.
function publicList() {
  return FREE_PROVIDERS.map(({ id, label, base_url, key_url, note }) => ({ id, label, base_url, key_url, note }));
}

module.exports = { FREE_PROVIDERS, providerFor, pickModels, publicList, cleanId };
