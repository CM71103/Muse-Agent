'use strict';
// voice-sources-editors.test.js - Learn my style also reads Gemini CLI,
// GitHub Copilot Chat (VS Code) and Cursor histories.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sources = require('../voice-sources');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'muse-voice-src-'));

test('Gemini CLI sessions: the last $set message list wins; replies count as assistant', (t) => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const chats = path.join(dir, 'proj', 'chats'); fs.mkdirSync(chats, { recursive: true });
  fs.writeFileSync(path.join(chats, 'session-1.jsonl'), [
    JSON.stringify({ sessionId: 's', projectHash: 'p', startTime: 'x', lastUpdated: 'x', kind: 'main' }),
    JSON.stringify({ $set: { messages: [{ type: 'user', content: [{ text: 'old' }] }] } }),
    JSON.stringify({ $set: { messages: [{ type: 'user', content: [{ text: 'how do I run tests?' }] }, { type: 'gemini', content: 'Run npm test.' }, { type: 'info', content: 'ignored' }] } }),
  ].join('\n'));
  assert.deepEqual(sources.parseGeminiChats(dir), [{ role: 'user', text: 'how do I run tests?' }, { role: 'assistant', text: 'Run npm test.' }]);
});

test('Copilot Chat: replays set and append updates and keeps only the markdown answer', (t) => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sess = path.join(dir, 'workspaceStorage', 'abc', 'chatSessions'); fs.mkdirSync(sess, { recursive: true });
  fs.writeFileSync(path.join(sess, 'one.jsonl'), [
    JSON.stringify({ kind: 0, v: { requests: [] } }),
    JSON.stringify({ kind: 2, k: ['requests'], v: [{ message: { text: 'fix the build' }, response: [] }] }),
    JSON.stringify({ kind: 2, k: ['requests', 0, 'response'], v: [{ kind: 'thinking', value: 'hmm' }, { value: 'Delete ' }, { kind: 'toolInvocationSerialized', invocationMessage: 'x' }, { value: 'the lockfile.' }] }),
    JSON.stringify({ kind: 1, k: ['requests', 0, 'elapsedMs'], v: 12 }),
  ].join('\n'));
  const empty = path.join(dir, 'globalStorage', 'emptyWindowChatSessions'); fs.mkdirSync(empty, { recursive: true });
  fs.writeFileSync(path.join(empty, 'old.json'), JSON.stringify({ requests: [{ message: { text: 'what is a monad?' }, response: [{ value: 'A design pattern.' }] }] }));
  assert.deepEqual(sources.parseCopilotChats(dir), [
    { role: 'user', text: 'fix the build' }, { role: 'assistant', text: 'Delete the lockfile.' },
    { role: 'user', text: 'what is a monad?' }, { role: 'assistant', text: 'A design pattern.' },
  ]);
});

test('Cursor: composer bubbles in header order, plus the older chat panel', (t) => {
  const dir = tmp(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const Database = require('better-sqlite3');
  fs.mkdirSync(path.join(dir, 'globalStorage'), { recursive: true });
  const db = new Database(path.join(dir, 'globalStorage', 'state.vscdb'));
  db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB); CREATE TABLE cursorDiskKV (key TEXT UNIQUE, value BLOB);');
  const put = db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
  put.run('bubbleId:c1:b2', JSON.stringify({ type: 2, text: 'Use a Map.' }));
  put.run('bubbleId:c1:b1', JSON.stringify({ type: 1, text: 'how do I dedupe?' }));
  put.run('composerData:c1', JSON.stringify({ fullConversationHeadersOnly: [{ bubbleId: 'b1', type: 1 }, { bubbleId: 'b2', type: 2 }] }));
  db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('workbench.panel.aichat.view.aichat.chatdata', JSON.stringify({ tabs: [{ bubbles: [{ type: 'user', text: 'rename this' }, { type: 'ai', rawText: 'Done.' }] }] }));
  db.close();
  assert.deepEqual(sources.parseCursorChats(dir), [
    { role: 'user', text: 'how do I dedupe?' }, { role: 'assistant', text: 'Use a Map.' },
    { role: 'user', text: 'rename this' }, { role: 'assistant', text: 'Done.' },
  ]);
});

test('discovery finds the three editors where they keep data', (t) => {
  const home = tmp(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.gemini', 'tmp'), { recursive: true });
  const base = process.platform === 'win32' ? ['AppData', 'Roaming'] : process.platform === 'darwin' ? ['Library', 'Application Support'] : ['.config'];
  fs.mkdirSync(path.join(home, ...base, 'Code', 'User', 'workspaceStorage'), { recursive: true });
  fs.mkdirSync(path.join(home, ...base, 'Cursor', 'User'), { recursive: true });
  const kinds = sources.discoverRoots({ home }).map(r => r.kind);
  for (const k of ['gemini-cli', 'copilot-chat', 'cursor-chat']) assert.ok(kinds.includes(k), `${k} in ${kinds}`);
});
