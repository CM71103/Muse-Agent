async function run(this: any, userText: string | null, opts: any = {}) {
  const { Agent, systemPrompt } = require('./agent');
  const { designContext } = require('./design.ts');
  const runLog = require('./run-log');
  this._cancelRequested = false;
  Agent.repairHistory(this.history);   // cheap no-op; heals interrupted history before the request
  this._runToolErrors = 0;             // per-run tool error metric (surfaced on done)
  const loopGuard = require('./loop-guard');
  this._runGuard = new loopGuard.RunGuard();   // repeated failing calls, per run
  let lastStepFailed = false;          // the previous tool step had a real failure
  let fixNudged = false;               // the explain-instead-of-fix nudge is sent once per run
  // Lessons from earlier mistakes in this project folder: a correction from the
  // user marks the previous request, and matching lessons join this turn.
  const lessons = require('./lessons');
  const lessonProject = this.cwdOverride || null;
  this._runLessons = lessonProject ? new lessons.RunLessons() : null;
  let lessonsBlock = '';
  if (lessonProject && userText !== null) {
    try {
      if (lessons.isCorrection(userText) && this._lastRunRequest) {
        lessons.record({ project: lessonProject, source: 'user', task: this._lastRunRequest, problem: `The user said the result was wrong: "${String(userText).slice(0, 200)}"` });
        this.events({ type: 'info', text: 'saved a lesson: the last result was wrong (Settings → You lists lessons)' });
      }
      const found = lessons.relevant(lessonProject, userText);
      lessonsBlock = lessons.guide(found);
      if (found.length) this.events({ type: 'info', text: `using ${found.length} lesson${found.length === 1 ? '' : 's'} from earlier mistakes in this project` });
    } catch { lessonsBlock = ''; }
  }
  this.lastMemoryTurnId = null;
  // The learned answer style lives at the TAIL of the system message, behind
  // a fixed marker, so it can be refreshed in place when a grade changes it —
  // without rebuilding (and losing) the rest of the system prompt.
  const VOICE_START = '# Muse answer style (learned locally from this user\'s preferences)';
  const readVoice = () => { try { return require('./voice').voiceGuide(); } catch { return ''; } };
  // The antislop rulebook, when the user puts it in force. It lives behind its
  // own marker at the tail of the system message, so switching it on or off
  // rewrites one block instead of rebuilding the prompt. A restored session
  // has the block but not the runtime state, so the selection is recovered
  // from the text: the rules survive a restart.
  const ANTI_START = '# Antislop rules in force for this session';
  const readAnti = () => {
    try {
      const anti = require('./antislop');
      const groups = this._antislopGroups === undefined
        ? anti.groupsFromGuide((this.history && this.history[0] && this.history[0].content) || '')
        : this._antislopGroups;
      return anti.guide(groups);
    } catch { return ''; }
  };
  // What the user wrote about themselves (Settings → You, "remember that …").
  // First in the tail: the user's own words outrank the learned style after it.
  const PERSONAL_START = '# About the user (written by the user, used in every chat)';
  const readPersonal = () => { try { return require('./personal').guide(); } catch { return ''; } };
  const SKILLS_START = '# Skills in force for this session';
  const readSkills = () => {
    try {
      const skills = require('./skills');
      const ids = this._skillIds === undefined
        ? skills.idsFromGuide((this.history && this.history[0] && this.history[0].content) || '')
        : this._skillIds;
      return ids.length ? skills.guide(ids, this.cwdOverride || null) : '';
    } catch { return ''; }
  };
  if (!this.history.length) {
    const design = this.cwdOverride ? designContext(this.cwdOverride) : null;
    const systemExtra = [opts.systemExtra || '', design?.text || ''].filter(Boolean).join('\n\n');
    const base = systemPrompt(this.cfg, systemExtra, this.cwdOverride, this.toolMap.has('spawn_agent'), this.sentinel.mode, this.hasViking, this.toolMap.has('sqlite_run_sql'), this.toolMap.has('create_dashboard'), this.toolMap.has('visual_render'), this.toolMap.has('critique'), this.toolMap.has('search_papers'), this.toolMap.has('preview_run'), this.toolMap.has('astryx_docs'), this.toolMap.has('research_brief'));
    const personalGuide = readPersonal();
    const voiceGuide = readVoice();
    const antiGuide = readAnti();
    const skillsGuide = readSkills();
    this._personalGuideApplied = personalGuide;
    this._voiceGuideApplied = voiceGuide;
    this._antiGuideApplied = antiGuide;
    this._skillsGuideApplied = skillsGuide;
    const tail = [personalGuide ? `${PERSONAL_START}\n${personalGuide}` : '', voiceGuide ? `${VOICE_START}\n${voiceGuide}` : '', antiGuide, skillsGuide].filter(Boolean).join('\n\n');
    this.history.push({ role: 'system', content: tail ? `${base}\n\n${tail}` : base });
  } else if (this.history[0] && this.history[0].role === 'system' && typeof this.history[0].content === 'string') {
    // A grade changes the learned style (the adaptive apply rewrites the
    // guide). The system message lives at history[0] for the whole session,
    // so refresh the style block when the guide changed — the new rules then
    // apply to THIS turn, and whatever else the system prompt carries
    // (project instructions, permission mode) is left untouched.
    const personalGuide = readPersonal();
    const voiceGuide = readVoice();
    const antiGuide = readAnti();
    const skillsGuide = readSkills();
    if (personalGuide !== this._personalGuideApplied || voiceGuide !== this._voiceGuideApplied || antiGuide !== this._antiGuideApplied || skillsGuide !== this._skillsGuideApplied) {
      // Everything before the voice block, and then before the antislop block:
      // both are written last, so the head is what came before them.
      const head = this.history[0].content.split(PERSONAL_START)[0].split(VOICE_START)[0].split(ANTI_START)[0].split(SKILLS_START)[0].replace(/\s+$/, '');
      const tail = [personalGuide ? `${PERSONAL_START}\n${personalGuide}` : '', voiceGuide ? `${VOICE_START}\n${voiceGuide}` : '', antiGuide, skillsGuide].filter(Boolean).join('\n\n');
      this.history[0].content = tail ? `${head}\n\n${tail}` : head;
      this._personalGuideApplied = personalGuide;
      this._voiceGuideApplied = voiceGuide;
      this._antiGuideApplied = antiGuide;
      this._skillsGuideApplied = skillsGuide;
    }
  }
  if (userText !== null) {
    // A user message may be multimodal (attachments): opts.content carries the
    // full part array [{type:'text'|'image_url', …}]; otherwise plain text.
    if (Array.isArray(opts.content) && opts.content.length) {
      this.history.push({ role: 'user', content: opts.content });
    } else {
      this.history.push({ role: 'user', content: userText });
    }
  }
  this._title ||= require('./session').titleFromHistory(this.history);
  this._runEventId = require('node:crypto').randomUUID();
  // Durable run receipts: accept is written before the run moves, every
  // terminal outcome closes it. A dangling accept (crash/quit mid-run) is
  // detected on restore so interrupted work is surfaced, never silently lost.
  const session = require('./session');
  const receipt = (status: string, extra: any = {}) => {
    try { session.appendReceipt(this.sessionId, { runId: this._runEventId, commandId: opts.commandId || null, status, ...extra }); } catch { /* receipts never break a run */ }
  };
  receipt('run_accepted', { request: runLog.clipRequest(userText, opts.content) });
  // What this run touched: file tools are noted here, the checkpoint adds the
  // hash each written file was left in, and the same facts close the receipt
  // and ride the done event so the ledger row needs no reconstruction.
  this._runTouched = runLog.fresh();
  this._runStartedAt = new Date().toISOString();
  this._runRequest = runLog.clipRequest(userText, opts.content);
  // File-change checkpoint (undo): write_file pre-images collected via
  // ctx.checkpoint land here; finalize pins post-run hashes for safe undo.
  const checkpoint = require('./checkpoint').begin(this._runEventId, this.sessionId);
  this._runCheckpoint = checkpoint;
  // Every exit goes through ckpt(), so lessons found in this run are saved there.
  const saveLessons = () => {
    try {
      for (const found of (this._runLessons && this._runLessons.found) || []) {
        lessons.record({ project: lessonProject, source: 'tool', task: this._runRequest, ...found });
      }
      if (this._runLessons) this._runLessons.found = [];
    } catch { /* lessons never break a run */ }
    this._lastRunRequest = this._runRequest;
  };
  const ckpt = () => {
    saveLessons();
    try {
      const entries = checkpoint.finalize();
      runLog.mergeCheckpoint(this._runTouched, entries, this.cwdOverride || process.cwd());
      return entries.length ? { runId: this._runEventId, files: entries.map((e: any) => e.path) } : undefined;
    } catch { return undefined; }
  };
  this.stripMemory();
  let memoryContext: any = null;
  const memBudget = () => ({
    contextLimit: this.ctxBudget,
    otherInputTokens: this.estimateHistoryTokens() + Agent.estimateTokens({ content: JSON.stringify(this.toolSchemas()) }),
    outputReserve: this.cfg.llm.max_tokens || 8192,
  });
  if (this.memory && userText !== null) {
    try {
      memoryContext = await this.memory.requestContext(userText, memBudget());
      const reason = memoryContext.clamp_reason;
      if (reason && (reason.startsWith('embed_failed') || reason.startsWith('embed_disabled'))) {
        if (this._lastEmbedNotice !== reason) {
          this._lastEmbedNotice = reason;
          this.events({ type: 'error', text: reason });
        }
      } else if (!reason) this._lastEmbedNotice = null;
    } catch (error) {
      memoryContext = null;
      this.events({ type: 'error', text: `memory: requestContext failed: proceeding without memory (${(error as Error).message})` });
    }
  }
  const restoreMemory = () => {
    this.stripMemory();
    if (lessonsBlock) this.appendMemorySection(lessonsBlock);
    if (memoryContext?.turn_id) {
      const block = this.memoryBlock(memoryContext);
      if (block) this.appendMemorySection(block);
    }
  };
  const usage: Record<string, number> = {};
  let missingUsage = false;
  let finalText = '';
  // The run's own facts, taken once so the receipt and the done event cannot
  // disagree about files, tokens or status.
  const runFacts = (outcome: string, extra: any = {}) => runLog.runRecord({
    runId: this._runEventId,
    request: this._runRequest,
    startedAt: this._runStartedAt,
    endedAt: new Date().toISOString(),
    outcome,
    usage,
    tokensMissing: missingUsage,
    toolErrors: this._runToolErrors || 0,
    touched: this._runTouched,
    ...extra,
  });
  const send = async (tools: any = this.toolSchemas()) => {
    if (this._cancelRequested) throw Object.assign(new Error('User cancelled'), { name: 'AbortError' });
    restoreMemory();
    const controller = this._beginAbort();
    try {
      let response: any = null;
      for (let repack = 0; ; repack++) {
        try {
          response = await this.sendWithMemory(memoryContext, controller.signal, tools, {
            onDelta: (text: string) => this.events({ type: 'delta', text }),
            onStreamReset: () => this.events({ type: 'stream_reset' }),
            onServerTool: (name: string, input: any) => this.events({ type: 'info', text: name === 'web_search'
              ? `Searched the web: ${String(input?.query || '').slice(0, 120)}`
              : `Read ${String(input?.url || 'a web page').slice(0, 160)}` }),
          });
          break;
        } catch (error) {
          // MEMORY_REPACK_REQUIRED / "retry turn to repack": the packed records
          // changed between prepare and send (edited, deleted or revoked). The
          // stale turn is already failed with a reason — repack a fresh context
          // and retry instead of surfacing a raw protocol error. Bounded: after
          // 2 repacks (or without memory/user text to repack) rethrow.
          const message = String((error as Error).message || error);
          if (!/MEMORY_REPACK_REQUIRED|retry turn to repack/.test(message) || repack >= 2
              || this._cancelRequested || !this.memory || userText === null) throw error;
          this.events({ type: 'info', text: 'memory: context changed before send: repacking and retrying' });
          if (memoryContext?.turn_id) {
            try { this.memory.failTurn(memoryContext.turn_id, 'unknown', 'memory_repack_required'); } catch { /* stale turn cleanup is best-effort */ }
          }
          memoryContext = await this.memory.requestContext(userText, memBudget());
          restoreMemory();
        }
      }
      if (!response.usage) missingUsage = true;
      else for (const [key, value] of Object.entries(response.usage)) {
        if (typeof value === 'number' && Number.isFinite(value)) usage[key] = (usage[key] || 0) + value;
      }
      return response;
    } finally { this._endAbort(); this.stripMemory(); }
  };
  const finishMemory = async (reason: string | null) => {
    if (memoryContext?.turn_id) {
      await this.memory.completeTurn(memoryContext.turn_id, {
        response: finalText, usage: missingUsage ? null : usage,
        outcome: { status: reason ? 'unknown' : 'completed', reason },
      });
      this.lastMemoryTurnId = memoryContext.turn_id;
    }
  };
  // Canonical envelope: provider-specific shapes stop at llm.js — the loop
  // consumes {text, toolCalls, reasoning} regardless of provider quirks.
  const { toWireAssistant, toCanonicalMessage } = require('./llm');
  const canonOf = (response: any) => response.canonical || toCanonicalMessage(response.message || {});
  try {
    for (let turn = 0; turn < this.maxTurns; turn++) {
      if (this._cancelRequested) throw Object.assign(new Error('User cancelled'), { name: 'AbortError' });
      this.events({ type: 'turn', turn });
      restoreMemory();
      await this.compactHistory();
      let response = await send();
      const canon = canonOf(response);
      if (!canon.toolCalls.length && lastStepFailed && !fixNudged && turn < this.maxTurns - 2
          && response.finish_reason !== 'length' && loopGuard.explainsInsteadOfFixing(canon.text)) {
        // The step before failed and the reply hands the fix to the user. One
        // nudge per run to try the fix itself; a second such reply stands.
        fixNudged = true;
        lastStepFailed = false;
        this.history.push({ role: 'assistant', content: canon.text });
        this.history.push({ role: 'user', name: 'synthetic', content: loopGuard.FIX_NUDGE });
        if (canon.text) this.events({ type: 'message', text: canon.text });
        this.events({ type: 'info', text: 'the last step failed and the reply only explained it: asking Muse to fix it' });
        continue;
      }
      if (!canon.toolCalls.length) {
        finalText = canon.text;
        let continuations = 0;
        while (response.finish_reason === 'length' && continuations < 5) {
          continuations++;
          this.history.push({ role: 'assistant', content: finalText });
          // name:'synthetic' marks live-loop scaffolding; agent.restore() drops
          // these so a restored session never shows them as real user turns.
          this.history.push({ role: 'user', name: 'synthetic', content: 'Continue exactly where you stopped. Do not repeat any part of your previous output, do not restate the task, just continue the code/text seamlessly from the exact cut point.' });
          this.events({ type: 'info', text: `output hit the token limit: continuing (${continuations}/5)` });
          response = await send();
          const next = canonOf(response);
          if (!next.text) break;
          finalText += (finalText.endsWith('\n') ? '' : '\n') + next.text;
        }
        if (this._cancelRequested) throw Object.assign(new Error('User cancelled'), { name: 'AbortError' });
        await finishMemory(response.finish_reason === 'stop' ? null : 'partial_response');
        const nativeReply = !continuations && Array.isArray(canon.native) && canon.native.length ? { _anthropic: canon.native } : {};
        this.history.push({ role: 'assistant', content: finalText, ...nativeReply });
        this.persist();
        const ckComplete = ckpt();
        const runComplete = runFacts('complete', { turns: turn + 1 });
        receipt('run_finished', runComplete);
        this.events({ type: 'message', text: finalText });
        this.events({ type: 'done', reason: 'complete', usage, tokensMissing: missingUsage, toolErrors: this._runToolErrors || 0, runId: this._runEventId, checkpoint: ckComplete, request: runComplete.request, files: runComplete.files, durationMs: runComplete.durationMs, outcome: runComplete.outcome });
        return { text: finalText, turns: turn + 1, memory_turn_id: memoryContext?.turn_id, usage, tokensMissing: missingUsage, checkpoint: ckComplete };
      }
      this.history.push(toWireAssistant(canon));
      if (canon.text) this.events({ type: 'message', text: canon.text });
      // Independent calls from one reply run in parallel; history keeps call order.
      const contents = await this.executeToolCalls(canon.toolCalls);
      for (let i = 0; i < canon.toolCalls.length; i++) {
        const call = canon.toolCalls[i];
        this.history.push({ role: 'tool', tool_call_id: call.id, content: contents[i] });
      }
      lastStepFailed = contents.some((c: string) => {
        try { const r = JSON.parse(c); return r && r.ok === false && r.code !== 'denied' && !r.cancelled; } catch { return false; }
      });
      // Three steps before the limit, ask for a clean stopping point instead of
      // letting the run end in the middle of a change.
      const left = this.maxTurns - turn - 1;
      if (this.maxTurns >= 8 && left === 3) {
        this.history.push({ role: 'user', name: 'synthetic', content: loopGuard.stepsLeftNote(left) });
        this.events({ type: 'info', text: `${left} steps left in this run: asking Muse to finish cleanly` });
      }
    }
    this.history.push({ role: 'user', name: 'synthetic', content: 'Turn limit reached. Please summarize progress so far and stop.' });
    const response = await send(null);
    finalText = canonOf(response).text || '(no reply)';
    await finishMemory('turn_limit');
    this.history.push({ role: 'assistant', content: finalText });
    this.persist();
    const ckMax = ckpt();
    const runMax = runFacts('max_turns', { turns: this.maxTurns });
    receipt('run_finished', runMax);
    this.events({ type: 'message', text: finalText });
    this.events({ type: 'done', reason: 'max_turns', usage, tokensMissing: missingUsage, toolErrors: this._runToolErrors || 0, runId: this._runEventId, checkpoint: ckMax, request: runMax.request, files: runMax.files, durationMs: runMax.durationMs, outcome: runMax.outcome });
    return { text: finalText, turns: this.maxTurns, memory_turn_id: memoryContext?.turn_id, usage, tokensMissing: missingUsage, checkpoint: ckMax };
  } catch (error) {
    const cancelled = this._cancelRequested || (error as Error).name === 'AbortError';
    if (memoryContext?.turn_id) this.memory.failTurn(memoryContext.turn_id, 'unknown',
      cancelled ? 'user_cancelled' : 'provider_or_transport_failure');
    if (cancelled) {
      // Stop answers immediately: done goes out first and the persistence
      // write follows off the critical path. A long session's history is a
      // slow synchronous JSON write, and doing it before done made Stop look
      // like it hung for seconds.
      const ckCancel = ckpt();
      const runCancel = runFacts('cancelled');
      receipt('run_finished', runCancel);
      this.events({ type: 'done', reason: 'cancelled', usage, tokensMissing: missingUsage, toolErrors: this._runToolErrors || 0, runId: this._runEventId, checkpoint: ckCancel, request: runCancel.request, files: runCancel.files, durationMs: runCancel.durationMs, outcome: runCancel.outcome });
      setImmediate(() => { try { this.persist(); } catch { /* partial progress is best-effort */ } });
      return { text: finalText || '(cancelled)', turns: 0, cancelled: true, memory_turn_id: memoryContext?.turn_id, usage, tokensMissing: missingUsage };
    }
    this.persist();   // a failed run still leaves resumable context behind
    ckpt();   // partial writes on a failed run stay undoable on disk
    receipt('run_finished', runFacts('error', { error: String((error as Error).message || error).slice(0, 200) }));
    throw error;
  } finally { this.stripMemory(); }
}
module.exports = { run };
