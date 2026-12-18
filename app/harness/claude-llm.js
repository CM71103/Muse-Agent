'use strict';
// claude-llm.js - native Claude connection through the official Anthropic SDK.
//
// Same interface as LlmClient in llm.js: chat(messages, tools, opts) takes the
// OpenAI-shaped history the agent keeps and returns {message, canonical,
// finish_reason, usage}. The Messages API content of every reply travels on
// the wire message as `_anthropic`, so the next request sends Claude's own
// blocks back unchanged: thinking, compaction summaries and web results stay
// valid instead of being rebuilt from plain text.

const fs = require('fs');
const { apiKey } = require('./config');

const DEFAULT_MODEL = 'claude-opus-5-5';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MIN_TASK_BUDGET = 20000;
const MAX_PDF_BYTES = 32 * 1024 * 1024;

const BETA = {
  compaction: 'compact-2026-01-12',
  fallback: 'server-side-fallback-2026-07-01',
  binding: 'thinking-binding-controls-2026-08-01',
  taskBudget: 'task-budgets-2026-03-13',
};

function hostOf(url) {
  try { return new URL(String(url || '')).hostname.toLowerCase(); } catch { return ''; }
}

function isClaudeConfig(cfg) {
  const llm = (cfg && cfg.llm) || {};
  if (String(llm.provider || '').toLowerCase() === 'anthropic') return true;
  return /(^|\.)anthropic\.com$/.test(hostOf(llm.base_url));
}

// What each model family accepts. Unknown ids get the conservative set, so an
// older or proxied model never receives a field it would reject.
function modelTraits(model) {
  const id = String(model || '').toLowerCase();
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?/.exec(id);
  const family = m ? m[1] : '';
  const version = m ? Number(m[2]) + (m[3] && m[3].length <= 2 ? Number(m[3]) / 10 : 0) : 0;
  const modern = !!m && (version >= 4.6 && !(family === 'haiku' && version < 5));
  return {
    adaptive: modern,
    effort: modern,
    compaction: modern,
    binding: modern,
    fallbacks: (['fable', 'mythos'].includes(family) && version >= 5.1)
      || (family === 'opus' && version >= 5) || (family === 'sonnet' && version >= 5.5),
    newWebTools: modern,
    contextWindow: family === 'haiku' && version < 5 ? 200000 : (m ? 1000000 : 200000),
  };
}

function claudeSettings(cfg) {
  const llm = (cfg && cfg.llm) || {};
  const effort = EFFORTS.includes(llm.effort) ? llm.effort : 'high';
  const budget = Number(llm.goal_task_budget) || 0;
  return {
    model: llm.model || DEFAULT_MODEL,
    effort,
    // Thinking shares the output limit; 8192 (the general default) is too small.
    maxTokens: Math.max(Number(llm.max_tokens) || 0, 32000),
    serverWeb: llm.claude_web !== false,
    compaction: llm.claude_compaction !== false,
    fallbacks: llm.claude_fallbacks !== false,
    goalTaskBudget: budget >= MIN_TASK_BUDGET ? Math.floor(budget) : 0,
    batchBackground: llm.claude_batch === true,
  };
}

// ---------- history: OpenAI shape -> Messages API ----------

function dataUrlParts(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(url || ''));
  return m ? { mediaType: m[1], data: m[2] } : null;
}

function documentBlock(part) {
  try {
    const meta = require('./attachments').loadMeta(part.id);
    if (!meta || meta.kind !== 'pdf') return null;
    const buf = fs.readFileSync(meta.path);
    if (buf.length > MAX_PDF_BYTES) return null;
    return {
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') },
      title: String(meta.name || 'document.pdf').slice(0, 200),
    };
  } catch { return null; }
}

function userBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return content == null ? [] : [{ type: 'text', text: JSON.stringify(content) }];
  const out = [];
  for (const part of content) {
    if (!part) continue;
    if (part.type === 'text') { if (part.text) out.push({ type: 'text', text: String(part.text) }); continue; }
    if (part.type === 'image_url') {
      const url = part.image_url && part.image_url.url;
      const inline = dataUrlParts(url);
      if (inline) out.push({ type: 'image', source: { type: 'base64', media_type: inline.mediaType, data: inline.data } });
      else if (/^https:\/\//i.test(String(url || ''))) out.push({ type: 'image', source: { type: 'url', url } });
      continue;
    }
    if (part.type === 'muse_document') {
      const doc = documentBlock(part);
      out.push(doc || { type: 'text', text: part.fallback_text || `[attached file: ${part.name || 'document'} could not be read]` });
      continue;
    }
    out.push({ type: 'text', text: JSON.stringify(part) });
  }
  return out;
}

function parseArgs(text) {
  try {
    const v = JSON.parse(text || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

// The saved Claude blocks are reused only while they still describe the same
// reply: same tool calls, in order. An edited message is rebuilt from its text.
function nativeMatches(msg) {
  if (!Array.isArray(msg._anthropic) || !msg._anthropic.length) return false;
  const nativeIds = msg._anthropic.filter(b => b && b.type === 'tool_use').map(b => b.id);
  const wireIds = (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).map(c => c && c.id);
  return nativeIds.length === wireIds.length && nativeIds.every((id, i) => id === wireIds[i]);
}

function assistantBlocks(msg) {
  if (nativeMatches(msg)) return msg._anthropic.map(b => ({ ...b }));
  const out = [];
  if (typeof msg.content === 'string' && msg.content.trim()) out.push({ type: 'text', text: msg.content });
  else if (Array.isArray(msg.content)) out.push(...userBlocks(msg.content).filter(b => b.type === 'text'));
  for (const c of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    if (!c || !c.id) continue;
    out.push({ type: 'tool_use', id: c.id, name: (c.function && c.function.name) || 'unknown', input: parseArgs(c.function && c.function.arguments) });
  }
  return out;
}

function toolResultBlock(msg) {
  let isError = false;
  let content;
  if (typeof msg.content === 'string') {
    content = msg.content || '(no output)';
    try { const r = JSON.parse(msg.content); isError = !!(r && r.ok === false); } catch { /* plain text output */ }
  } else {
    const blocks = userBlocks(msg.content).filter(b => b.type === 'text' || b.type === 'image');
    content = blocks.length ? blocks : '(no output)';
  }
  return { type: 'tool_result', tool_use_id: msg.tool_call_id, content, ...(isError ? { is_error: true } : {}) };
}

// Returns {system, messages}. Leading system messages become the system
// prompt; later ones become a note inside the user turn they precede.
function toClaudeMessages(history) {
  const system = [];
  const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };
  let leading = true;
  for (const msg of history || []) {
    if (!msg) continue;
    if (msg.role === 'system') {
      const text = typeof msg.content === 'string' ? msg.content : userBlocks(msg.content).map(b => b.text || '').join('\n');
      if (!text) continue;
      if (leading) system.push(text);
      else push('user', [{ type: 'text', text: `<system-note>\n${text}\n</system-note>` }]);
      continue;
    }
    leading = false;
    if (msg.role === 'assistant') push('assistant', assistantBlocks(msg));
    else if (msg.role === 'tool') push('user', [toolResultBlock(msg)]);
    else push('user', userBlocks(msg.content));
  }
  // Tool results must open their user turn.
  for (const m of out) {
    if (m.role !== 'user') continue;
    const results = m.content.filter(b => b.type === 'tool_result');
    if (results.length && m.content[0].type !== 'tool_result') m.content = [...results, ...m.content.filter(b => b.type !== 'tool_result')];
  }
  if (!out.length || out[0].role !== 'user') out.unshift({ role: 'user', content: [{ type: 'text', text: '(continuing)' }] });
  return { system: system.join('\n\n'), messages: out };
}

// Messages the server still reads: a compaction block replaces everything
// before it, so local size estimates should start there too.
function liveSlice(history) {
  const list = history || [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m && m.role === 'assistant' && Array.isArray(m._anthropic) && m._anthropic.some(b => b && b.type === 'compaction')) {
      return [...list.filter(x => x && x.role === 'system').slice(0, 1), ...list.slice(i)];
    }
  }
  return list;
}

// ---------- tools ----------

const STRICT_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties', 'description', 'enum', 'items']);
function strictCompatible(schema) {
  if (!schema || typeof schema !== 'object') return false;
  if (Object.keys(schema).some(k => !STRICT_KEYS.has(k))) return false;
  if (schema.type === 'object') {
    const props = schema.properties || {};
    const names = Object.keys(props);
    if (schema.additionalProperties !== false) return false;
    const req = new Set(schema.required || []);
    if (names.some(n => !req.has(n))) return false;
    return names.every(n => strictCompatible(props[n]));
  }
  if (schema.type === 'array') return strictCompatible(schema.items);
  return ['string', 'number', 'integer', 'boolean'].includes(schema.type);
}

const TYPE_CHECK = {
  string: v => typeof v === 'string',
  number: v => typeof v === 'number' && Number.isFinite(v),
  integer: v => Number.isInteger(v),
  boolean: v => typeof v === 'boolean',
  array: v => Array.isArray(v),
  object: v => v !== null && typeof v === 'object' && !Array.isArray(v),
};

// Streamed tool input is parsed tolerantly, so a cut-off reply can look like
// valid but incomplete input. Check it against the schema before it runs.
function validateInput(input, schema) {
  if (!TYPE_CHECK.object(input)) return 'input is not an object';
  if (!schema || typeof schema !== 'object') return null;
  for (const key of schema.required || []) {
    if (!(key in input)) return `missing required field "${key}"`;
  }
  for (const [key, value] of Object.entries(input)) {
    const prop = schema.properties && schema.properties[key];
    if (!prop || !prop.type) continue;
    const types = Array.isArray(prop.type) ? prop.type : [prop.type];
    if (value === null && types.includes('null')) continue;
    if (!types.some(t => !TYPE_CHECK[t] || TYPE_CHECK[t](value))) return `field "${key}" has the wrong type`;
  }
  return null;
}

function webTools(traits) {
  return traits.newWebTools
    ? [{ type: 'web_search_20260318', name: 'web_search', max_uses: 8 }, { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 8 }]
    : [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }, { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 8 }];
}

function toClaudeTools(tools, { eager, serverWeb, traits }) {
  const list = Array.isArray(tools) ? tools : [];
  const reserved = serverWeb ? new Set(['web_search', 'web_fetch']) : new Set();
  const out = [];
  for (const t of list) {
    if (!t || !t.name || reserved.has(t.name)) continue;
    const schema = t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} };
    const tool = { name: t.name, description: String(t.description || '').slice(0, 10000), input_schema: schema };
    if (strictCompatible(schema)) tool.strict = true;
    if (eager) tool.eager_input_streaming = true;
    out.push(tool);
  }
  if (serverWeb) out.push(...webTools(traits));
  return out;
}

// ---------- reply: Messages API -> canonical ----------

const FINISH = { end_turn: 'stop', stop_sequence: 'stop', tool_use: 'tool_calls', max_tokens: 'length', refusal: 'content_filter', pause_turn: 'stop', compaction: 'stop' };

function sourcesOf(content) {
  const seen = new Map();
  for (const block of content) {
    for (const c of (block && block.type === 'text' && Array.isArray(block.citations)) ? block.citations : []) {
      const url = c && c.url;
      if (url && !seen.has(url)) seen.set(url, String(c.title || url).replace(/[[\]]/g, '').slice(0, 120));
    }
  }
  return [...seen.entries()];
}

function toCanonical(final, schemas) {
  const content = Array.isArray(final.content) ? final.content : [];
  let text = content.filter(b => b && b.type === 'text').map(b => b.text || '').join('');
  const sources = sourcesOf(content);
  if (sources.length) text += `\n\nSources:\n${sources.map(([url, title], i) => `${i + 1}. [${title}](${url})`).join('\n')}`;
  const truncated = final.stop_reason === 'max_tokens';
  const toolCalls = content.filter(b => b && b.type === 'tool_use').map(b => {
    const problem = truncated ? 'the reply was cut off by the output limit' : validateInput(b.input, schemas.get(b.name));
    // Unparseable arguments make the agent return an "invalid JSON arguments"
    // result to the model, which then re-issues the call.
    return { id: b.id, name: b.name, arguments: problem ? `{"invalid_input": ${JSON.stringify(problem)}` : JSON.stringify(b.input || {}) };
  });
  const reasoning = content.filter(b => b && b.type === 'thinking').map(b => b.thinking || '').filter(Boolean).join('\n\n');
  let refusal = '';
  if (final.stop_reason === 'refusal') {
    const category = final.stop_details && final.stop_details.category;
    refusal = `Claude declined this request${category ? ` (${category})` : ''}.`;
    if (!text.trim()) text = refusal;
  }
  return { role: 'assistant', text, toolCalls, reasoning, refusal, native: content };
}

function usageOf(u) {
  if (!u) return null;
  const input = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const output = u.output_tokens || 0;
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    cache_read_input_tokens: u.cache_read_input_tokens || 0,
    cache_creation_input_tokens: u.cache_creation_input_tokens || 0,
  };
}

function addUsage(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) if (typeof v === 'number') out[k] = (out[k] || 0) + v;
  return out;
}

function abortError() {
  return Object.assign(new Error('cancelled by user'), { name: 'AbortError' });
}

// SDK errors -> the messages Muse's error help already recognises.
function friendlyError(e, model) {
  if (!e || e.name === 'AbortError') return e;
  const name = e.constructor && e.constructor.name;
  if (name === 'APIUserAbortError') return abortError();
  const status = e.status;
  const detail = (e.error && e.error.error && e.error.error.message) || e.message || String(e);
  if (status) {
    const err = new Error(`LLM HTTP ${status}: ${detail} (model: ${model})`);
    err.status = status;
    if (status === 429 || status >= 500) err.transient = true;
    return err;
  }
  if (/api key|apiKey|authentication|credentials/i.test(detail)) {
    return new Error('No API key. Sign in with "ant auth login" in a terminal, or add a Claude API key in Settings.');
  }
  return e;
}

class ClaudeClient {
  constructor(cfg, opts = {}) {
    this.fullCfg = cfg;
    this.cfg = cfg.llm;
    this.isClaude = true;
    this._sdk = opts.sdk || null;
    this._client = opts.client || null;
  }

  get settings() { return claudeSettings(this.fullCfg); }
  get traits() { return modelTraits(this.settings.model); }
  get contextWindow() { return this.traits.contextWindow; }

  // Anthropic's own endpoint, or a proxy the user set; the SDK appends /v1.
  get baseURL() {
    const base = String(this.cfg.base_url || '').replace(/\/+$/, '').replace(/\/v1$/, '');
    return base || undefined;
  }

  get direct() {
    const host = hostOf(this.baseURL || 'https://api.anthropic.com');
    return host === 'api.anthropic.com';
  }

  client() {
    if (this._client) return this._client;
    const Anthropic = this._sdk || require('@anthropic-ai/sdk').default || require('@anthropic-ai/sdk');
    let key = apiKey(this.fullCfg);
    // A key saved for another provider is never sent to Anthropic.
    const origin = this.cfg.key_origin ? String(this.cfg.key_origin).toLowerCase() : '';
    if (key && origin && origin !== `https://${hostOf(this.baseURL || 'https://api.anthropic.com')}`) key = '';
    const options = {
      maxRetries: Math.max(0, Math.min(Number(this.cfg.retry_attempts) || 4, 8)),
      timeout: Math.max(Number(this.cfg.timeout_s) || 0, 600) * 1000,
    };
    if (key) options.apiKey = key;
    if (this.baseURL) options.baseURL = this.baseURL;
    // With no key here the SDK uses ANTHROPIC_API_KEY or the "ant auth login" profile.
    this._client = new Anthropic(options);
    return this._client;
  }

  liveSlice(history) { return liveSlice(history); }

  buildParams(messages, tools, opts = {}) {
    const s = this.settings;
    const traits = modelTraits(s.model);
    const { system, messages: claudeMessages } = toClaudeMessages(messages);
    const toolList = opts._noTools ? [] : toClaudeTools(tools, {
      eager: this.direct, serverWeb: s.serverWeb && !opts._noTools && Array.isArray(tools) && tools.length > 0, traits,
    });
    const betas = [];
    const params = {
      model: s.model,
      max_tokens: opts.maxTokens || s.maxTokens,
      messages: claudeMessages,
      // Automatic caching: the server caches up to the last block, so each
      // turn of a long tool loop reads the earlier turns from cache.
      cache_control: { type: 'ephemeral' },
    };
    if (system) params.system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
    if (toolList.length) { params.tools = toolList; params.tool_choice = { type: 'auto' }; }
    if (traits.adaptive) {
      params.thinking = { type: 'adaptive', display: 'summarized' };
      // Muse rewrites old turns (compaction, repairs). Drop thinking that no
      // longer matches instead of failing the whole request.
      if (traits.binding) {
        params.thinking.block_binding = { prefix_mismatch_behavior: 'drop_block' };
        betas.push(BETA.binding);
      }
    }
    const output = {};
    if (traits.effort) output.effort = opts.effort && EFFORTS.includes(opts.effort) ? opts.effort : s.effort;
    if (opts.taskBudget && opts.taskBudget >= MIN_TASK_BUDGET) {
      output.task_budget = { type: 'tokens', total: Math.floor(opts.taskBudget) };
      betas.push(BETA.taskBudget);
    }
    if (Object.keys(output).length) params.output_config = output;
    if (s.compaction && traits.compaction && !opts._noTools) {
      params.context_management = { edits: [{ type: 'compact_20260112' }] };
      betas.push(BETA.compaction);
    }
    if (s.fallbacks && traits.fallbacks && this.direct) {
      params.fallbacks = 'default';
      betas.push(BETA.fallback);
    }
    if (betas.length) params.betas = betas;
    const schemas = new Map(toolList.filter(t => t.input_schema).map(t => [t.name, t.input_schema]));
    return { params, schemas };
  }

  async chat(messages, tools, opts = {}) {
    if (opts.signal && opts.signal.aborted) throw abortError();
    const { params, schemas } = this.buildParams(messages, tools, opts);
    if (opts.batch) return this._batchOne(params, schemas, opts);
    let final = null;
    try {
      final = await this._streamWithContinue(params, opts);
      if (final.stop_reason === 'max_tokens' && !final.content.some(b => b.type === 'text' && b.text) && !final.content.some(b => b.type === 'tool_use')) {
        // Thinking used the whole output limit; try once with more room.
        opts.onStreamReset?.();
        final = await this._streamWithContinue({ ...params, max_tokens: Math.min(params.max_tokens * 2, 128000) }, opts);
      }
    } catch (e) {
      if (opts.signal && opts.signal.aborted) throw abortError();
      throw friendlyError(e, params.model);
    }
    return this._result(final, schemas);
  }

  _result(final, schemas) {
    const canonical = toCanonical(final, schemas);
    const message = { role: 'assistant', content: canonical.text || null };
    if (canonical.toolCalls.length) {
      message.tool_calls = canonical.toolCalls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } }));
    }
    if (canonical.native.length) message._anthropic = canonical.native;
    const hasTools = canonical.toolCalls.length > 0;
    let finish = FINISH[final.stop_reason] || 'stop';
    if (finish === 'tool_calls' && !hasTools) finish = 'stop';
    return { message, canonical, finish_reason: finish, usage: final.usage_total || usageOf(final.usage) };
  }

  // A server-tool turn can pause; send it back so the server continues it.
  async _streamWithContinue(params, opts) {
    let current = params;
    const content = [];
    let usage = null;
    let last = null;
    for (let round = 0; round < 6; round++) {
      last = await this._streamOnce(current, opts);
      content.push(...(last.content || []));
      usage = addUsage(usage, usageOf(last.usage));
      if (last.stop_reason !== 'pause_turn') break;
      current = { ...params, messages: [...current.messages, { role: 'assistant', content: last.content }] };
    }
    return { ...last, content, usage_total: usage };
  }

  async _streamOnce(params, opts) {
    const stream = this.client().beta.messages.stream(params, opts.signal ? { signal: opts.signal } : undefined);
    if (opts.onDelta) stream.on('text', delta => { if (delta) opts.onDelta(delta); });
    if (opts.onReasoning) stream.on('thinking', delta => { if (delta) opts.onReasoning(delta); });
    if (opts.onServerTool) {
      stream.on('contentBlock', block => {
        if (block && block.type === 'server_tool_use') opts.onServerTool(block.name, block.input || {});
      });
    }
    return stream.finalMessage();
  }

  // Background work at half price: one request as a Message Batch, polled
  // until it ends. Cancelling the job cancels the batch.
  async _batchOne(params, schemas, opts) {
    const { betas, ...body } = params;
    const client = this.client();
    const batches = client.beta.messages.batches;
    const { sleepAbortable } = require('./llm');
    let batch;
    try {
      batch = await batches.create({ requests: [{ custom_id: 'muse-1', params: body }], ...(betas ? { betas } : {}) });
      let wait = 5000;
      while (batch.processing_status !== 'ended') {
        try { await sleepAbortable(wait, opts.signal); }
        catch (e) { await batches.cancel(batch.id).catch(() => {}); throw e; }
        wait = Math.min(wait * 1.5, 60000);
        batch = await batches.retrieve(batch.id);
      }
      for await (const item of await batches.results(batch.id)) {
        if (item.custom_id !== 'muse-1') continue;
        if (item.result.type !== 'succeeded') throw new Error(`Claude batch request ${item.result.type}`);
        return this._result(item.result.message, schemas);
      }
      throw new Error('Claude batch finished without a result');
    } catch (e) {
      if (opts.signal && opts.signal.aborted) throw abortError();
      throw friendlyError(e, params.model);
    }
  }

  // Exact input size from the API; null when counting is unavailable.
  async countTokens(messages, tools, opts = {}) {
    try {
      const { params } = this.buildParams(messages, tools, opts);
      const { max_tokens, cache_control, fallbacks, ...countable } = params;
      const res = await this.client().beta.messages.countTokens(countable, opts.signal ? { signal: opts.signal } : undefined);
      return typeof res.input_tokens === 'number' ? res.input_tokens : null;
    } catch { return null; }
  }
}

function createLlmClient(cfg) {
  if (isClaudeConfig(cfg)) return new ClaudeClient(cfg);
  const { LlmClient } = require('./llm');
  return new LlmClient(cfg);
}

module.exports = {
  ClaudeClient, createLlmClient, isClaudeConfig, modelTraits, claudeSettings,
  toClaudeMessages, toClaudeTools, toCanonical, validateInput, strictCompatible, liveSlice,
  DEFAULT_MODEL, EFFORTS, MIN_TASK_BUDGET,
};
