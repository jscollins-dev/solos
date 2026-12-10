// Runs files: one JSON line per worker session the runner started, in .solos/runs/YYYY-MM.jsonl of the space (the UTC
// month of the commit that adds the line). A line holds only the fixed fields below: no free text, worker output or
// environment. Earlier lines never change and a runs file is never deleted or moved, except by the owner. The runner
// (cli/lib/runner.mjs) writes them with Event: ran; CI (cli/lib/signers.mjs) checks them with checkLine.
import path from 'node:path';

export const RUNS_DIR = '.solos/runs';
export const isRunsPath = rel => !!rel && (rel === RUNS_DIR || rel.startsWith(RUNS_DIR + '/'));
export const FIELDS = ['job', 'executor', 'model', 'start', 'end', 'ending', 'tokens_in', 'tokens_out', 'cost'];
// How a session ended. done, review, waiting and dropped: what the job became. crashed (non-zero exit), gave-up (exit 0)
// and timed-out (the runner's time limit): the job is still in progress and held. limit: the executor's usage limit.
// unclaimed: the worker never took the job. moved: someone else holds it now. cut-short: the runner died first.
export const ENDINGS = ['done', 'review', 'waiting', 'dropped', 'crashed', 'gave-up', 'timed-out', 'limit', 'unclaimed', 'moved', 'cut-short'];
export const NUMBERS = ['tokens_in', 'tokens_out', 'cost'];
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
const MODEL = /^[A-Za-z0-9][\w.:@/+-]{0,99}$/;

// The runs file for a commit made at `date`: its UTC month.
export const runsFile = date => path.posix.join(RUNS_DIR, `${date.toISOString().slice(0, 7)}.jsonl`);

// One line, its fields in order. Numbers come from the executor's `report` entry, else null.
export function makeLine({ job, executor, model = null, start, end, ending, tokens_in = null, tokens_out = null, cost = null }) {
  const v = { job, executor, model, start, end, ending, tokens_in, tokens_out, cost };
  const bad = checkLine(v, { job, executor });
  if (bad) throw new Error(`runs line: ${bad}`);
  return JSON.stringify(v);
}

// Why a parsed line is not one the runner writes for `job` and `executor`, or null.
export function checkLine(v, { job, executor }) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'is not a JSON object';
  const keys = Object.keys(v);
  const extra = keys.filter(k => !FIELDS.includes(k)); const missing = FIELDS.filter(k => !keys.includes(k));
  if (extra.length || missing.length) return `has fields ${keys.join(', ') || 'none'}; a runs line has exactly ${FIELDS.join(', ')}`;
  if (v.job !== job) return `names job ${v.job}, not ${job}`;
  if (v.executor !== executor) return `names executor ${v.executor}, not ${executor}`;
  if (v.model !== null && !(typeof v.model === 'string' && MODEL.test(v.model))) return 'has a model that is not a model id or null';
  for (const k of ['start', 'end']) if (typeof v[k] !== 'string' || !ISO.test(v[k]) || Number.isNaN(Date.parse(v[k]))) return `has ${k} that is not a UTC time`;
  if (Date.parse(v.end) < Date.parse(v.start)) return 'ends before it starts';
  if (!ENDINGS.includes(v.ending)) return `has ending ${JSON.stringify(v.ending)}, not one of ${ENDINGS.join(', ')}`;
  for (const k of NUMBERS) if (v[k] !== null && !(typeof v[k] === 'number' && Number.isFinite(v[k]) && v[k] >= 0)) return `has ${k} that is not a number or null`;
  return null;
}

// The numbers a worker reported, read from the JSON it printed last, at the dotted paths of the executor's `report`
// entry ({ "tokens_in": "usage.input_tokens", ... }). Anything missing, not a number, or not JSON is null.
export function readReport(output, report) {
  const empty = Object.fromEntries(NUMBERS.map(k => [k, null]));
  if (!report || typeof report !== 'object') return empty;
  const json = lastJson(output);
  if (!json) return empty;
  const at = p => (typeof p === 'string' ? p.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), json) : undefined);
  return Object.fromEntries(NUMBERS.map(k => { const n = at(report[k]); return [k, typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null]; }));
}

function lastJson(text) {
  const t = String(text || '').trim();
  const tries = [t, t.split('\n').pop().trim()]; // the whole output, or its last line: never JSON from earlier on
  for (const s of tries) { try { const j = JSON.parse(s); if (j && typeof j === 'object' && !Array.isArray(j)) return j; } catch {} }
  return null;
}
