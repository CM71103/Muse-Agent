'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ClaudeClient, createLlmClient, isClaudeConfig, modelTraits, toClaudeMessages, toClaudeTools,
  validateInput, strictCompatible, liveSlice,
} = require('../claude-llm');
const { LlmClient, toWireAssistant } = require('../llm');

const cfg = (llm = {}) => ({ llm: { base_url: 'https://api.anthropic.com/v1', model: 'claude-opus-5-5', api_key: 'test-key', ...llm } });

// A stand-in for the SDK client: records requests and replays scripted replies.
function fakeClient(replies, extra = {}) {
  const calls = [];
  const client = {
    calls,
    beta: {
      messages: {
        stream(params) {
          calls.push(params);
          const reply = replies.shift();
          const handlers = {};
          return {
            on(event, fn) { handlers[event] = fn; return this; },
            async finalMessage() {
              for (const d of reply.deltas || []) handlers.text && handlers.text(d);
              for (const b of reply.content) handlers.contentBlock && handlers.contentBlock(b);
              return { stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 }, ...reply };
            },
          };
        },
        countTokens: async params => { calls.push({ count: params }); return { input_tokens: 4321 }; },
        ...extra,
      },
    },
  };
  return client;
}

test('Claude is chosen for Anthropic endpoints only', () => {
  assert.equal(isClaudeConfig(cfg()), true);
  assert.equal(isClaudeConfig({ llm: { provider: 'anthropic', base_url: 'https://proxy.example/v1' } }), true);
  assert.equal(isClaudeConfig({ llm: { base_url: 'https://api.deepseek.com/v1' } }), false);
  assert.equal(isClaudeConfig({ llm: { base_url: 'https://anthropic.com.evil.example/v1' } }), false);
  assert.ok(createLlmClient(cfg()) instanceof ClaudeClient);
  assert.ok(createLlmClient({ llm: { base_url: 'https://api.deepseek.com/v1' } }) instanceof LlmClient);
});

test('model traits keep older models on fields they accept', () => {
  const opus = modelTraits('claude-opus-5-5');
  assert.equal(opus.adaptive, true);
  assert.equal(opus.fallbacks, true);
  assert.equal(opus.contextWindow, 1000000);
  const haiku = modelTraits('claude-haiku-4-5');
  assert.equal(haiku.adaptive, false);
  assert.equal(haiku.compaction, false);
  assert.equal(haiku.contextWindow, 200000);
  assert.equal(modelTraits('claude-sonnet-4-20250514').adaptive, false);
  assert.equal(modelTraits('claude-sonnet-4-6').adaptive, true);
  assert.equal(modelTraits('claude-sonnet-4-6').fallbacks, false);
});

test('history converts to Messages API turns', () => {
  const { system, messages } = toClaudeMessages([
    { role: 'system', content: 'You are Muse.' },
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'assistant', content: 'Reading.', tool_calls: [
      { id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } },
      { id: 't2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.js"}' } }] },
    { role: 'tool', tool_call_id: 't1', content: 'one' },
    { role: 'tool', tool_call_id: 't2', content: '{"ok":false,"error":"missing"}' },
    { role: 'system', content: 'Folder changed.' },
  ]);
  assert.equal(system, 'You are Muse.');
  assert.equal(messages.length, 3);
  assert.equal(messages[0].content[1].type, 'image');
  assert.equal(messages[0].content[1].source.media_type, 'image/png');
  assert.deepEqual(messages[1].content.map(b => b.type), ['text', 'tool_use', 'tool_use']);
  assert.deepEqual(messages[1].content[1].input, { path: 'a.js' });
  assert.deepEqual(messages[2].content.map(b => b.type), ['tool_result', 'tool_result', 'text']);
  assert.equal(messages[2].content[1].is_error, true);
  assert.match(messages[2].content[2].text, /Folder changed/);
});

test('saved Claude blocks are sent back unchanged while they still match', () => {
  const native = [{ type: 'thinking', thinking: 'plan', signature: 'sig' }, { type: 'tool_use', id: 't1', name: 'grep', input: { q: 'x' } }];
  const wire = toWireAssistant({ text: '', toolCalls: [{ id: 't1', name: 'grep', arguments: '{"q":"x"}' }], native });
  assert.deepEqual(wire._anthropic, native);
  const kept = toClaudeMessages([{ role: 'user', content: 'go' }, wire, { role: 'tool', tool_call_id: 't1', content: 'hit' }]);
  assert.equal(kept.messages[1].content[0].type, 'thinking');
  // An edited message (different calls) is rebuilt from its own fields.
  const edited = { ...wire, tool_calls: [{ id: 't9', type: 'function', function: { name: 'grep', arguments: '{}' } }] };
  const rebuilt = toClaudeMessages([{ role: 'user', content: 'go' }, edited, { role: 'tool', tool_call_id: 't9', content: 'hit' }]);
  assert.deepEqual(rebuilt.messages[1].content.map(b => b.type), ['tool_use']);
});

test('requests use caching, adaptive thinking, effort, compaction and fallbacks', () => {
  const client = new ClaudeClient(cfg({ effort: 'xhigh' }));
  const tools = [
    { name: 'read_file', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } },
    { name: 'web_fetch', description: 'local fetch', parameters: { type: 'object', properties: { url: { type: 'string', format: 'uri' } } } },
  ];
  const { params } = client.buildParams([{ role: 'system', content: 'S' }, { role: 'user', content: 'hi' }], tools);
  assert.equal(params.model, 'claude-opus-5-5');
  assert.deepEqual(params.cache_control, { type: 'ephemeral' });
  assert.deepEqual(params.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(params.thinking.type, 'adaptive');
  assert.equal(params.thinking.display, 'summarized');
  assert.equal(params.thinking.block_binding.prefix_mismatch_behavior, 'drop_block');
  assert.equal(params.output_config.effort, 'xhigh');
  assert.equal(params.context_management.edits[0].type, 'compact_20260112');
  assert.equal(params.fallbacks, 'default');
  assert.ok(params.max_tokens >= 32000);
  for (const beta of ['compact-2026-01-12', 'server-side-fallback-2026-07-01', 'thinking-binding-controls-2026-08-01']) assert.ok(params.betas.includes(beta), beta);
  assert.equal(params.temperature, undefined);
  const read = params.tools.find(t => t.name === 'read_file');
  assert.equal(read.strict, true);
  assert.equal(read.eager_input_streaming, true);
  // Anthropic's web tools replace the local ones of the same name.
  assert.deepEqual(params.tools.filter(t => t.name === 'web_fetch').map(t => t.type), ['web_fetch_20260318']);
  assert.ok(params.tools.some(t => t.type === 'web_search_20260318'));
});

test('options can be switched off and older models get a plain request', () => {
  const off = new ClaudeClient(cfg({ claude_web: false, claude_compaction: false, claude_fallbacks: false }));
  const p1 = off.buildParams([{ role: 'user', content: 'hi' }], [{ name: 'web_fetch', parameters: { type: 'object', properties: {} } }]).params;
  assert.equal(p1.context_management, undefined);
  assert.equal(p1.fallbacks, undefined);
  assert.deepEqual(p1.tools.map(t => t.type), [undefined]);
  const old = new ClaudeClient(cfg({ model: 'claude-haiku-4-5' }));
  const p2 = old.buildParams([{ role: 'user', content: 'hi' }], []).params;
  assert.equal(p2.thinking, undefined);
  assert.equal(p2.output_config, undefined);
  assert.equal(p2.betas, undefined);
  // A proxy gets no eager streaming flag and no server-side fallback.
  const proxy = new ClaudeClient({ llm: { provider: 'anthropic', base_url: 'https://proxy.example/v1', model: 'claude-opus-5-5' } });
  const p3 = proxy.buildParams([{ role: 'user', content: 'hi' }], [{ name: 'x', parameters: { type: 'object', properties: {} } }]).params;
  assert.equal(p3.tools[0].eager_input_streaming, undefined);
  assert.equal(p3.fallbacks, undefined);
});

test('goal mode passes a task budget only when it is large enough', () => {
  const client = new ClaudeClient(cfg());
  const p = client.buildParams([{ role: 'user', content: 'hi' }], [], { taskBudget: 150000 }).params;
  assert.deepEqual(p.output_config.task_budget, { type: 'tokens', total: 150000 });
  assert.ok(p.betas.includes('task-budgets-2026-03-13'));
  assert.equal(client.buildParams([{ role: 'user', content: 'hi' }], [], { taskBudget: 500 }).params.output_config.task_budget, undefined);
});

test('a streamed reply becomes the canonical envelope with Claude blocks kept', async () => {
  const sdk = fakeClient([{ deltas: ['Hel', 'lo'], stop_reason: 'tool_use', usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 20 }, content: [
    { type: 'thinking', thinking: 'need a file', signature: 's' },
    { type: 'text', text: 'Hello' },
    { type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'a.js' } },
  ] }]);
  const client = new ClaudeClient(cfg(), { client: sdk });
  const deltas = [];
  const res = await client.chat([{ role: 'user', content: 'hi' }], [{ name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }], { onDelta: d => deltas.push(d) });
  assert.deepEqual(deltas, ['Hel', 'lo']);
  assert.equal(res.finish_reason, 'tool_calls');
  assert.equal(res.canonical.text, 'Hello');
  assert.equal(res.canonical.reasoning, 'need a file');
  assert.deepEqual(JSON.parse(res.canonical.toolCalls[0].arguments), { path: 'a.js' });
  assert.equal(res.message._anthropic.length, 3);
  assert.equal(res.usage.prompt_tokens, 1000);
  assert.equal(res.usage.cache_read_input_tokens, 900);
  assert.equal(res.usage.completion_tokens, 20);
});

test('tool input that fails its schema is not run', async () => {
  const sdk = fakeClient([{ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 7 } }] }]);
  const client = new ClaudeClient(cfg(), { client: sdk });
  const res = await client.chat([{ role: 'user', content: 'hi' }], [{ name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }]);
  assert.throws(() => JSON.parse(res.canonical.toolCalls[0].arguments));
  assert.equal(validateInput({}, { type: 'object', required: ['path'] }), 'missing required field "path"');
  assert.equal(validateInput({ path: 'a' }, { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }), null);
});

test('web sources are listed under the answer and paused turns continue', async () => {
  const sdk = fakeClient([
    { stop_reason: 'pause_turn', content: [{ type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'node 24' } }] },
    { content: [{ type: 'text', text: 'Node 24 is LTS.', citations: [{ type: 'web_search_result_location', url: 'https://nodejs.org/en', title: 'Node.js' }] }] },
  ]);
  const seen = [];
  const client = new ClaudeClient(cfg(), { client: sdk });
  const res = await client.chat([{ role: 'user', content: 'node?' }], [{ name: 'x', parameters: { type: 'object', properties: {} } }], { onServerTool: (n, i) => seen.push([n, i.query]) });
  assert.equal(sdk.calls.length, 2);
  assert.equal(sdk.calls[1].messages.at(-1).role, 'assistant');
  assert.deepEqual(seen, [['web_search', 'node 24']]);
  assert.match(res.canonical.text, /Sources:\n1\. \[Node\.js\]\(https:\/\/nodejs\.org\/en\)/);
  assert.equal(res.usage.prompt_tokens, 20);
});

test('a refusal is reported in words', async () => {
  const sdk = fakeClient([{ stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [] }]);
  const res = await new ClaudeClient(cfg(), { client: sdk }).chat([{ role: 'user', content: 'x' }], []);
  assert.equal(res.finish_reason, 'content_filter');
  assert.match(res.canonical.text, /declined this request \(cyber\)/);
});

test('HTTP errors keep the wording the error help recognises', async () => {
  const err = Object.assign(new Error('invalid x-api-key'), { status: 401 });
  const sdk = { beta: { messages: { stream() { return { on() { return this; }, finalMessage: async () => { throw err; } }; } } } };
  await assert.rejects(new ClaudeClient(cfg(), { client: sdk }).chat([{ role: 'user', content: 'x' }], []), /LLM HTTP 401/);
});

test('background requests can run as a batch', async () => {
  let polls = 0;
  const batches = {
    create: async body => { assert.equal(body.requests[0].params.model, 'claude-opus-5-5'); assert.ok(Array.isArray(body.betas)); return { id: 'b1', processing_status: 'in_progress' }; },
    retrieve: async () => { polls++; return { id: 'b1', processing_status: 'ended' }; },
    results: async () => (async function* () { yield { custom_id: 'muse-1', result: { type: 'succeeded', message: { stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: '{"lessons":[]}' }] } } }; })(),
    cancel: async () => {},
  };
  const sdk = fakeClient([], { batches });
  const client = new ClaudeClient(cfg(), { client: sdk });
  const { sleepAbortable } = require('../llm');
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => realSetTimeout(fn, 0);
  try {
    const res = await client.chat([{ role: 'user', content: 'x' }], null, { batch: true });
    assert.equal(res.canonical.text, '{"lessons":[]}');
    assert.equal(polls, 1);
  } finally { global.setTimeout = realSetTimeout; }
  assert.equal(typeof sleepAbortable, 'function');
});

test('exact token counts come from the API and compaction shortens the live history', async () => {
  const sdk = fakeClient([]);
  const client = new ClaudeClient(cfg(), { client: sdk });
  assert.equal(await client.countTokens([{ role: 'user', content: 'x' }], []), 4321);
  assert.equal(sdk.calls[0].count.max_tokens, undefined);
  const history = [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'old' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'new' },
    { role: 'assistant', content: 'x', _anthropic: [{ type: 'compaction', content: 'summary' }, { type: 'text', text: 'x' }] },
    { role: 'user', content: 'next' },
  ];
  assert.deepEqual(liveSlice(history).map(m => m.content), ['S', 'x', 'next']);
  assert.equal(liveSlice(history.slice(0, 4)).length, 4);
});

test('strict mode is used only for schemas it can enforce', () => {
  assert.equal(strictCompatible({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false }), true);
  assert.equal(strictCompatible({ type: 'object', properties: { a: { type: 'string' } } }), false);
  assert.equal(strictCompatible({ type: 'object', properties: { a: { type: 'string', minLength: 1 } }, required: ['a'], additionalProperties: false }), false);
  const tools = toClaudeTools([{ name: 'a', parameters: { type: 'object', properties: {} } }], { eager: false, serverWeb: false, traits: modelTraits('claude-opus-5-5') });
  assert.equal(tools[0].strict, undefined);
});

test('a key saved for another provider is not sent to Anthropic', () => {
  let seen = null;
  class FakeSdk { constructor(o) { seen = o; } }
  new ClaudeClient(cfg({ key_origin: 'https://api.deepseek.com' }), { sdk: FakeSdk }).client();
  assert.equal(seen.apiKey, undefined);
  new ClaudeClient(cfg({ key_origin: 'https://api.anthropic.com' }), { sdk: FakeSdk }).client();
  assert.equal(seen.apiKey, 'test-key');
  assert.equal(seen.baseURL, 'https://api.anthropic.com');
});
