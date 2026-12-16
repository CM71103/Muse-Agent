'use strict';
// loop-guard.js - small checks that keep a long agent run on track.
//
// Each one targets a way runs go wrong on big projects:
//  - the same failing call sent again and again (blockRepeat)
//  - a final answer that explains an error instead of fixing it (explainsInsteadOfFixing)
//  - notes or summary files nobody asked for (unrequestedNotesFile)
//  - running out of steps mid-change (stepsLeftNote)
// All of them are plain functions over the run's own facts: no model call, no I/O
// except the existence check the caller passes in.

const path = require('path');

// The same tool with the same arguments, whatever order the keys came in.
function callSignature(name, args) {
  const sorted = (v) => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])]));
    return v;
  };
  let body = '';
  try { body = JSON.stringify(sorted(args || {})); } catch { body = String(args); }
  return `${name}:${body}`;
}

const MAX_SAME_FAILURES = 2;

class RunGuard {
  constructor() { this.failures = new Map(); }
  // After two identical failures the third identical call is not run: nothing
  // about it changed, so it would fail the same way and burn a step.
  blockRepeat(sig) {
    const n = this.failures.get(sig) || 0;
    if (n < MAX_SAME_FAILURES) return '';
    return `This exact call already failed ${n} times in this run, so it was not run again. Read the error, change the approach (different arguments, read the file first, or another command), or tell the user what is blocking you.`;
  }
  noteResult(sig, ok) {
    if (ok) this.failures.delete(sig);
    else this.failures.set(sig, (this.failures.get(sig) || 0) + 1);
  }
}

// Names that are notes about the work rather than the work itself.
const NOTES_NAME = /^(?:notes?|summary|summaries|changes?|changelog-draft|plan|todo|implementation[-_ ]?(?:notes|summary|plan)?|progress|report|work[-_ ]?log|fix(?:es)?[-_ ]?summary|.*[-_](?:summary|notes|report))\.(?:md|txt)$/i;

// write_file creating a new notes-style file that the request never mentioned.
// Existing files are never blocked: editing a real NOTES.md is ordinary work.
function unrequestedNotesFile(filePath, request, exists) {
  if (!filePath || exists) return '';
  const base = path.basename(String(filePath));
  if (!NOTES_NAME.test(base)) return '';
  const req = String(request || '').toLowerCase();
  const stem = base.toLowerCase().replace(/\.(md|txt)$/, '');
  const asked = req.includes(base.toLowerCase()) || req.includes(stem)
    || /\b(notes?|summary|summari[sz]e|write[- ]?up|report|changelog|document|docs?|markdown|\.md|readme|plan|todo)\b/.test(req);
  if (asked) return '';
  return `${base} looks like a notes or summary file, and the user did not ask for one. Put explanations and summaries in your reply; write files only for the work itself.`;
}

const ERROR_TALK = /\b(error|errors|failed|fails|failing|failure|exception|not found|cannot|can't|couldn't|could not|unable to|denied)\b/i;
const HANDING_BACK = /\b(you (?:can|could|should|need to|may want to|might want to|will need to)|try (?:running|to)|to fix (?:this|it)|run the following|manually|on your end|on your side)\b/i;

// A final reply, right after a failed tool step, that tells the user how to fix
// the error instead of fixing it. A reply that ends by asking the user
// something is a real question and is left alone.
function explainsInsteadOfFixing(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/\?\s*$/.test(t.slice(-300).replace(/[`*_)\]\s]+$/, ''))) return false;
  return ERROR_TALK.test(t) && HANDING_BACK.test(t);
}

const FIX_NUDGE = 'Your last tool step failed, and your reply explains the problem instead of solving it. If you can fix it yourself, do it now with your tools: read the error, change the approach, and check the result. Stop only if you truly need something from the user, and then say exactly what and why.';

function stepsLeftNote(left) {
  return `Only ${left} steps are left in this run. Finish at a clean point: complete or undo the change in progress, do not start new work, and then reply with what was done, what is left, and how the user can check it.`;
}

module.exports = { callSignature, RunGuard, unrequestedNotesFile, explainsInsteadOfFixing, stepsLeftNote, FIX_NUDGE, MAX_SAME_FAILURES };
