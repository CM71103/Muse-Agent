const { classifyUserMemory } = require('../memory/core/capture.ts');

function hashText(text: string) {
  return 'sha256:' + require('node:crypto').createHash('sha256').update(text || '').digest('hex');
}
module.exports = {
  async sendWithMemory(this: any, ctx: any, signal?: AbortSignal, tools: any = this.toolSchemas(), streamEvents?: { onDelta?: (text: string) => void; onStreamReset?: () => void }) {
    const { Agent } = require('./agent');
    this.refreshPermissionMode();
    const messages = structuredClone(this.history);
    // Safety net: a text-only model must never receive image parts — not even
    // ones left in history from an earlier turn (session restored, model
    // switched since). The text part survives; only the pixels are dropped.
    try {
      const caps = require('./model-caps');
      if (!caps.modelIsVisionCapable(String((this.cfg && this.cfg.llm && this.cfg.llm.model) || ''), this.cfg || {})) {
        for (const m of messages) {
          if (!m || !Array.isArray(m.content)) continue;
          const kept = m.content.filter((p: any) => p && p.type !== 'image_url');
          m.content = kept.length ? kept : [{ type: 'text', text: '[image omitted: the selected model cannot see images]' }];
        }
      }
    } catch { /* capability check is best-effort */ }
    // A PDF goes to Claude as the document itself; other models get its text.
    if (!this.llm?.isClaude) {
      for (const m of messages) {
        if (!m || !Array.isArray(m.content)) continue;
        m.content = m.content.map((p: any) => p && p.type === 'muse_document'
          ? { type: 'text', text: p.fallback_text || `[attached file: ${p.name || 'document'}]` } : p);
      }
    }
    require('./tool-images.ts').appendToolImages(this, messages);
    if (ctx?.turn_id) {
      this.memory.commitPrepared(ctx); // Revalidate deleted/revoked records at every send.
      if (this.memorySection() !== this.memoryBlock(ctx)) {
        this.memory.failTurn(ctx.turn_id, 'unknown', 'payload_changed_before_send');
        throw new Error('Memory payload changed before send; retry turn to repack.');
      }
    }
    // After a Claude compaction the server reads only from the summary on.
    const counted = this.llm?.liveSlice ? this.llm.liveSlice(messages) : messages;
    let input = counted.reduce((n: number, message: any) => n + Agent.estimateTokens(message), 0)
      + Agent.estimateTokens({ content: JSON.stringify(tools) });
    const reserve = (this.cfg.llm.max_tokens || 8192) + 256;
    // The estimate is rough; near the limit ask Claude for the exact count.
    if (this.llm?.countTokens && input + reserve > this.ctxBudget * 0.7) {
      const exact = await this.llm.countTokens(counted, tools, { signal });
      if (typeof exact === 'number') input = exact;
    }
    if (input + reserve > this.ctxBudget) {
      if (ctx?.turn_id) this.memory.failTurn(ctx.turn_id, 'unknown', 'request_budget_overflow');
      throw new Error('Request exceeds context limit; shorten conversation or raise context limit.');
    }
    // Goal mode gives Claude a token budget for the whole loop, when one is set.
    const taskBudget = this._goalActive && this.llm?.isClaude ? this.llm.settings.goalTaskBudget : 0;
    const result = await this.llm.chat(messages, tools, { signal, ...streamEvents, ...(taskBudget ? { taskBudget } : {}) });
    if (ctx?.turn_id && !ctx._acknowledged) {
      this.memory.acknowledgeSent(ctx.turn_id, ctx.packed_ids,
        hashText(Agent.memorySectionOf(messages)), ctx.citation_map);
      ctx._acknowledged = true;
    }
    return result;
  },
  async ingestUserTurn(this: any, userText: string) {
    if (!this.memory || this.memory.projectId === null || !userText) return;
    const id = `user:${this.sessionId}:${this._runEventId}`;
    this._collectSourceEvent({ source_event_id: id, text: String(userText).slice(0, 2000), provenance: 'user', type: 'fact' });
    try {
      const durable = classifyUserMemory(userText);
      if (durable) await this.memory.ingest([{ source_event_id: id,
        text: durable.text, provenance: 'user', type: durable.type }]);
      // The answer is already complete. Keep capture durable as pending_embed
      // without holding the composer on provider latency. requestContext()
      // flushes these rows before the next turn's retrieval; no detached job.
    } catch (error) {
      this.events({ type: 'error', text: `memory: capture deferred (${(error as Error).message})` });
    }
  },
  async ingestToolResult(this: any, name: string, resultText: string, callId: string) {
    if (!this.memory || this.memory.projectId === null || !resultText) return;
    this._collectSourceEvent({ source_event_id: `tool:${this.sessionId}:${this._runEventId}:${callId}`,
      text: `${name}: ${resultText}`.slice(0, 2000), provenance: 'tool', type: 'fact' });
  },
  _collectSourceEvent(this: any, event: any) {
    this._sourceEvents ||= [];
    if (this._sourceEvents.length >= 200) return;
    this._sourceEvents.push(event);
  },
  async endSessionExtract(this: any) {
    if (!this.memory) return null;
    const memory = this.memory;
    const events = (this._sourceEvents || []).slice();
    this._sourceEvents = [];
    if (!events.length) return { skipped: 'no_events' };
    try {
      const result = await memory.extractSession(events);
      this.events({ type: 'info', text: result.ok
        ? `memory: extraction ${result.extracted} new, ${result.deduped || 0} dup`
        : `memory: extraction skipped (${result.reason})` });
      return result;
    } catch (error) {
      this.events({ type: 'error', text: `memory: extraction failed (${(error as Error).message})` });
      return { ok: false, reason: String((error as Error).message || error) };
    }
  },
};
