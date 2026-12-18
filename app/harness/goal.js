'use strict';
// goal.js - /goal: keep working until the goal is shown to be met, not just claimed.
//
//   /goal make the tests pass --check "npm test" --rounds 6
//
// A model that judges its own finish either stops early or circles, so the
// finish is decided outside the model:
//  1. Contract. Before any work, the model turns the goal into 2-6 observable
//     "done when" criteria. A criterion that a command can prove carries that
//     command. Commands the user gives with --check are used as given; commands
//     the model proposes must pass safeCheck (one plain command: no chaining,
//     redirects, installs, network, deletes or git changes), or the criterion is
//     judged from evidence instead.
//  2. Rounds. Each round is one ordinary agent run with the goal, the criteria
//     and a short ledger of earlier rounds.
//  3. Checks. After each round the app runs the check commands itself, through
//     the sentinel like any other command. Criteria without a command are
//     judged by a separate model call that sees only the evidence.
// It stops when every criterion is met, when the rounds run out, when two
// rounds in a row change nothing, or when the user presses Stop.

const fs = require('fs');
const path = require('path');

const DEFAULT_ROUNDS = 5;
const MAX_ROUNDS = 12;
const MAX_CRITERIA = 6;

const USAGE = 'Goal mode: `/goal <what you want> [--check "command"] [--rounds N]`. Muse keeps working in rounds until every "done when" criterion is shown to be met. Example: `/goal make the login tests pass --check "npm test"`.';

function parseGoal(raw) {
  let text = String(raw || '').replace(/^\s*\/goal\b/i, '').trim();
  const checks = [];
  text = text.replace(/--check(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/gi, (_, a, b, c) => { checks.push((a || b || c).trim()); return ' '; });
  let rounds = DEFAULT_ROUNDS;
  text = text.replace(/--rounds(?:=|\s+)(\d+)/gi, (_, n) => { rounds = Math.max(1, Math.min(MAX_ROUNDS, Number(n) || DEFAULT_ROUNDS)); return ' '; });
  return { goal: text.replace(/\s+/g, ' ').trim(), checks: checks.filter(Boolean), rounds };
}

// A check the model proposed: one plain command that only reads and reports.
const BLOCKED = /(?:^|[\s/\\])(?:rm|rmdir|del|erase|rd|format|mkfs|shutdown|reboot|sudo|su|chmod|chown|curl|wget|ssh|scp|ftp|nc|powershell|pwsh|reg|taskkill|kill|killall|mv|move|cp|copy)(?:\.exe)?(?=\s|$)|\bgit\s+(?:push|pull|fetch|reset|clean|checkout|switch|rebase|merge|commit|stash|restore|rm|mv|tag|branch\s+-[dD])\b|\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|remove|uninstall|update|upgrade|publish|link)\b|\bpip3?\s+(?:install|uninstall)\b|\bcargo\s+(?:install|publish)\b|\bgo\s+(?:install|get)\b/i;
function safeCheck(cmd) {
  const c = String(cmd || '').trim();
  if (!c || c.length > 200) return false;
  if (/[;&|<>`$\n\r]|\(\s*\)/.test(c)) return false;   // chaining, redirects, substitution
  if (/^none$/i.test(c)) return false;
  return !BLOCKED.test(c);
}

// Commands the project already offers, shown to the model so it does not invent one.
function projectCommands(dir) {
  const out = [];
  const has = (f) => { try { return fs.existsSync(path.join(dir, f)); } catch { return false; } };
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    for (const name of ['test', 'build', 'lint', 'typecheck', 'check']) {
      if (pkg.scripts && pkg.scripts[name]) out.push(name === 'test' ? 'npm test' : `npm run ${name}`);
    }
  } catch { /* no package.json */ }
  if (has('Cargo.toml')) out.push('cargo test', 'cargo build');
  if (has('go.mod')) out.push('go test ./...', 'go build ./...');
  if (has('pyproject.toml') || has('pytest.ini') || has('setup.py')) out.push('python -m pytest -q');
  return out;
}

const textOf = (res) => (res && res.canonical && res.canonical.text) || (res && res.message && res.message.content) || '';

// Stop aborts these calls too: requestCancel() aborts agent._auxAbort.
async function ask(agent, system, user) {
  const abort = new AbortController();
  agent._auxAbort = abort;
  try {
    const res = await agent.llm.chat([{ role: 'system', content: system }, { role: 'user', content: user }], [], { signal: abort.signal });
    return String(textOf(res) || '');
  } finally { if (agent._auxAbort === abort) agent._auxAbort = null; }
}

// "1. result | check: command" lines -> criteria.
function parseCriteria(reply) {
  const criteria = [];
  for (const line of String(reply || '').split('\n')) {
    const m = /^\s*\d+[.)]\s*(.+?)\s*(?:\|\s*check\s*:\s*(.*))?$/i.exec(line);
    if (!m || !m[1].trim()) continue;
    let check = (m[2] || '').trim().replace(/^`+|`+$/g, '');
    if (!safeCheck(check)) check = '';
    criteria.push({ text: m[1].replace(/\*\*/g, '').trim().slice(0, 240), check, trusted: false });
    if (criteria.length >= MAX_CRITERIA) break;
  }
  return criteria;
}

async function makeContract(agent, goal, userChecks, known) {
  const criteria = userChecks.map(c => ({ text: `\`${c}\` succeeds`, check: c, trusted: true }));
  try {
    const reply = await ask(agent,
      'You turn a goal into a short "done when" contract for a coding agent. Reply with 2 to 6 numbered lines and nothing else, each in this exact form:\n1. <observable result> | check: <one command that exits 0 only when this is true, or none>\nRules for a check: a single plain command (tests, build, lint, a compile check, or a file test). No chaining (; && |), no redirects, no installs, no network, no deletes, no git changes. Prefer the project\'s own commands. Use "none" when no command can prove the result.',
      [`Goal: ${goal}`,
        known.length ? `Commands this project already has: ${known.join(', ')}` : 'The project lists no standard commands.',
        userChecks.length ? `The user already gave these checks, do not repeat them: ${userChecks.join(', ')}` : ''].filter(Boolean).join('\n'));
    for (const c of parseCriteria(reply)) {
      if (criteria.length >= MAX_CRITERIA) break;
      if (c.check && criteria.some(x => x.check === c.check)) continue;
      criteria.push(c);
    }
  } catch { /* fall through to the goal itself */ }
  if (!criteria.length) criteria.push({ text: goal, check: '', trusted: false });
  return criteria;
}

async function runCheck(agent, command, id) {
  // Checks are the supervisor's, not the run's: the loop guard and the lesson
  // tracker of the finished run must not see (or block) them.
  const guard = agent._runGuard, lessons = agent._runLessons;
  agent._runGuard = null; agent._runLessons = null;
  try {
    const out = await agent.executeToolCall({ id, name: 'shell', arguments: JSON.stringify({ command, timeout_s: 600 }) });
    let r = {};
    try { r = JSON.parse(out); } catch { /* unreadable result counts as a failure */ }
    const detail = String(r.error || r.output || '').trim().split('\n').filter(Boolean).slice(-3).join(' / ').slice(0, 300);
    return { ok: r.ok === true, detail };
  } finally { agent._runGuard = guard; agent._runLessons = lessons; }
}

// Criteria no command can prove: a separate call rules on them from evidence only.
async function judge(agent, goal, items, evidence) {
  if (!items.length) return [];
  try {
    const reply = await ask(agent,
      'You check whether a coding agent met its criteria. Judge only from the evidence given; the agent\'s own claim of success is not evidence. If the evidence does not show a criterion is met, it is not met. Reply with one JSON object and nothing else: {"results":[{"n":1,"met":true,"why":"short reason"}]}',
      [`Goal: ${goal}`, 'Criteria:', ...items.map((c, i) => `${i + 1}. ${c.text}`), '', 'Evidence:', evidence].join('\n'));
    const m = /\{[\s\S]*\}/.exec(reply);
    const parsed = m ? JSON.parse(m[0]) : null;
    const results = Array.isArray(parsed && parsed.results) ? parsed.results : [];
    return items.map((_, i) => {
      const r = results.find(x => Number(x && x.n) === i + 1) || {};
      return { ok: r.met === true, detail: String(r.why || 'no ruling').slice(0, 300) };
    });
  } catch (e) {
    return items.map(() => ({ ok: false, detail: `could not judge: ${String(e && e.message || e).slice(0, 120)}` }));
  }
}

function contractText(criteria) {
  return criteria.map((c, i) => `${i + 1}. ${c.text}${c.check ? ` (check: \`${c.check}\`)` : ' (judged from evidence)'}`).join('\n');
}

function roundPrompt(goal, criteria, ledger, round, rounds) {
  return [
    `Goal mode, round ${round} of ${rounds}.`,
    `Goal: ${goal}`,
    '',
    'Done when:',
    contractText(criteria),
    '',
    ledger.length ? `What happened so far:\n${ledger.join('\n')}` : 'This is the first round.',
    '',
    'Work toward the goal now: change the code, then run the checks yourself to see where you stand. When you stop, the app runs every check itself and judges the rest from evidence, so saying "done" counts for nothing without proof. Stop when you believe every criterion is met, or when you need something from the user (then say exactly what).',
  ].join('\n');
}

// While a goal runs, the agent marks itself so a Claude connection can pass
// the goal's token budget with each request.
async function runGoal(args) {
  const agent = args && args.agent;
  if (agent) agent._goalActive = true;
  try { return await runGoalRounds(args); }
  finally { if (agent) agent._goalActive = false; }
}

async function runGoalRounds({ agent, raw, commandId, systemExtra = '' }) {
  const say = (text) => agent.events({ type: 'message', text });
  const { goal, checks, rounds } = parseGoal(raw);
  if (!goal) { say(USAGE); return { text: USAGE, turns: 0 }; }
  const dir = agent.cwdOverride;
  if (!dir) {
    const text = 'Goal mode works inside a project folder. Open one (the folder button above the chat box), then send the goal again.';
    say(text);
    return { text, turns: 0 };
  }
  agent._cancelRequested = false;
  const cancelled = () => !!agent._cancelRequested;

  agent.events({ type: 'info', text: 'goal mode: writing the "done when" criteria' });
  const criteria = await makeContract(agent, goal, checks, projectCommands(dir));
  if (cancelled()) return { text: '(cancelled)', turns: 0, cancelled: true };
  say(`**Goal:** ${goal}\n\n**Done when:**\n${contractText(criteria)}\n\nUp to ${rounds} rounds. After each round I run the checks myself.`);

  const ledger = [];
  let status = criteria.map(() => ({ ok: false, detail: 'not checked yet' }));
  let turns = 0;
  let stalled = 0;
  let lastFailing = '';
  let round = 0;
  let reason = 'rounds';
  for (round = 1; round <= rounds; round++) {
    if (round > 1) agent.events({ type: 'goal_round', round, rounds });
    const res = await agent.run(roundPrompt(goal, criteria, ledger, round, rounds), { systemExtra, ...(round === 1 && commandId ? { commandId } : {}) });
    turns += res.turns || 0;
    if (res.cancelled || cancelled()) { reason = 'cancelled'; break; }
    const written = ((agent._runTouched && agent._runTouched.written) || []).map(f => (typeof f === 'string' ? f : f.path)).filter(Boolean);

    agent.events({ type: 'info', text: `goal mode: checking round ${round}` });
    status = [];
    for (let i = 0; i < criteria.length; i++) {
      const c = criteria[i];
      status[i] = c.check ? await runCheck(agent, c.check, `goal-${round}-${i}`) : null;
      if (cancelled()) break;
    }
    if (cancelled()) { reason = 'cancelled'; break; }
    const open = criteria.map((c, i) => (c.check ? null : i)).filter(i => i !== null);
    if (open.length) {
      const evidence = [
        `Files written this round: ${written.length ? written.slice(0, 40).join(', ') : 'none'}`,
        ...criteria.map((c, i) => (c.check ? `Check \`${c.check}\`: ${status[i].ok ? 'passed' : `failed (${status[i].detail})`}` : '')).filter(Boolean),
        `The agent's final reply this round:\n${String(res.text || '').slice(0, 4000)}`,
      ].join('\n');
      const rulings = await judge(agent, goal, open.map(i => criteria[i]), evidence);
      open.forEach((idx, k) => { status[idx] = rulings[k]; });
    }

    const failing = criteria.map((c, i) => (status[i].ok ? '' : String(i + 1))).filter(Boolean);
    ledger.push(`Round ${round}: ${failing.length ? `not met yet: ${failing.map(n => `#${n} (${status[Number(n) - 1].detail || 'no detail'})`).join('; ')}` : 'every criterion met'}. Files written: ${written.length ? written.slice(0, 12).map(p => path.basename(p)).join(', ') : 'none'}.`);
    if (ledger.length > 8) ledger.splice(0, ledger.length - 8);
    agent.events({ type: 'info', text: `goal mode: round ${round}: ${criteria.length - failing.length} of ${criteria.length} criteria met` });
    if (!failing.length) { reason = 'met'; break; }
    const key = failing.join(',');
    stalled = (key === lastFailing && !written.length) ? stalled + 1 : 0;
    lastFailing = key;
    if (stalled >= 1) { reason = 'stalled'; break; }
    if (cancelled()) { reason = 'cancelled'; break; }
  }

  const used = Math.min(round, rounds);
  const head = {
    met: `**Goal met** after ${used} round${used === 1 ? '' : 's'}. Every criterion was checked by the app, not taken on Muse's word.`,
    rounds: `**Goal not met yet.** ${rounds} round${rounds === 1 ? '' : 's'} used. Send the goal again to keep going, or add rounds with \`--rounds\`.`,
    stalled: `**Stopped: no progress.** Two rounds in a row ended with the same criteria failing and no files changed. The details below show what is blocking it.`,
    cancelled: '**Goal mode stopped** because you pressed Stop.',
  }[reason];
  const lines = criteria.map((c, i) => {
    const s = status[i] || { ok: false, detail: 'not checked' };
    return `- ${s.ok ? '✓' : '✗'} ${c.text}${c.check ? ` (\`${c.check}\`)` : ''}${s.ok ? '' : `: ${s.detail || 'not met'}`}`;
  });
  const text = `${head}\n\n${lines.join('\n')}`;
  say(text);
  return { text, turns, cancelled: reason === 'cancelled', goal: { reason, rounds: used, met: status.map(s => !!(s && s.ok)) } };
}

module.exports = { runGoal, parseGoal, safeCheck, parseCriteria, projectCommands, USAGE };
