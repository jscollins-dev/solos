// Pipeline files (spec: "Pipelines"): areas/<area>/pipelines/<name>/README.md, with a `steps:` list in its frontmatter,
// one step per line in flow-map style. Job frontmatter stays flat; this reads only this small subset:
//   - { id: build, title: Build the site, after: [archive], review_of: x, gate: owner|ship, model: m, check: "<command>" }
// A comma ends a value only where a `key:` follows, so titles may hold commas ("Accessibility, SEO and checks");
// quote a title that has ", word:" in it.
import fs from 'node:fs';
import path from 'node:path';
import { findCycle } from './deps.mjs';
import { isPlanned } from './allowlist.mjs';

const KEYS = ['id', 'title', 'after', 'review_of', 'gate', 'model', 'check'];
const GATES = ['owner', 'ship'];
// Splits a step's inside at commas that start a new `key:`, outside quotes and brackets.
function splitStep(s) {
  const parts = []; let cur = ''; let q = null; let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    // A quote opens only where a value starts (after `:`, `[` or `,`), so an apostrophe in "the bakery's voice" is text.
    if (q) { if (c === q) q = null; } else if ((c === '"' || c === "'") && /(^|[:\[,])\s*$/.test(cur)) q = c;
    else if (c === '[') depth++; else if (c === ']') depth--;
    else if (c === ',' && !depth && /^\s*[a-z_]+\s*:/.test(s.slice(i + 1))) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  return [...parts, cur];
}
const unquote = v => (/^(["']).*\1$/.test(v) ? v.slice(1, -1) : v);

export const pipelineRel = (area, name) => path.join('areas', area, 'pipelines', name, 'README.md');
export const isPipelineName = s => /^[a-z0-9][a-z0-9-]*$/.test(s || '');

// The children that plan a job's steps, as step id -> child: those planned from a step whose `pipeline` is still the job's.
// A step id means nothing across pipelines, so a child of another one plans nothing here. job plan, job done, job approve
// and CI all ask this.
export const plannedSteps = (pipeline, children) => new Map(children.filter(c => isPlanned(c.data) && c.data.pipeline === pipeline).map(c => [c.data.step, c]));

// Why a job's pipeline keeps it from being finished, or null: it has a step that `planned` (plannedSteps) lacks (a dropped
// child counts, as for job plan), or it cannot be read. `text` is the file's, or null where there is none. A job planned from a
// step (`step` set) only records the pipeline it came from, so while its `pipeline` is its parent's it has nothing of its
// own to plan; one the owner has given another pipeline plans that one like any job.
export function unfinishedPipeline({ step, pipeline }, parentPipeline, text, planned) {
  if ((step && step !== 'none' && pipeline === parentPipeline) || text === null) return null;
  const p = parsePipeline(text);
  if (p.problems.length) return `has a pipeline (${pipeline}) with problems, so its steps cannot be checked`;
  const left = p.steps.filter(s => !planned.has(s.id)).map(s => s.id);
  return left.length ? `has ${pipeline} steps with no job yet: ${left.join(', ')}` : null;
}

// unfinishedPipeline for a job in the checkout, given every job in the space.
export function unfinishedIn(space, d, jobs) {
  const file = isPipelineName(d.pipeline) ? space.file(pipelineRel(d.area, d.pipeline)) : null;
  return unfinishedPipeline(d, jobs.find(j => j.id === d.parent)?.data.pipeline,
    file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null,
    plannedSteps(d.pipeline, jobs.filter(j => j.data.parent === d.id)));
}

// Every pipeline file in the space, as paths relative to its root.
export function pipelineFiles(space) {
  const out = [];
  for (const area of fs.existsSync(space.file('areas')) ? fs.readdirSync(space.file('areas')).sort() : []) {
    const dir = space.file('areas', area, 'pipelines');
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir).sort()) if (fs.statSync(path.join(dir, name)).isDirectory()) out.push(pipelineRel(area, name));
  }
  return out;
}

// { title, steps: [{ id, title, after: [], review_of, gate, model, line }], problems: [{ line, problem }] }.
// Line numbers count from 1 in the file. A file with problems is not planned.
export function parsePipeline(text) {
  const problems = []; const steps = [];
  const add = (line, problem) => problems.push({ line, problem });
  const lines = text.split('\n');
  if (lines[0] !== '---') { add(1, 'has no frontmatter (--- on the first line)'); return { title: null, steps, problems }; }
  const end = lines.indexOf('---', 1);
  if (end < 0) { add(1, 'frontmatter is not closed with ---'); return { title: null, steps, problems }; }
  let title = null; let inSteps = false; let sawSteps = false;
  for (let i = 1; i < end; i++) {
    const l = lines[i]; const n = i + 1;
    if (!l.trim() || l.trim().startsWith('#')) continue;
    const top = l.match(/^([a-z_][a-z0-9_]*):\s*(.*)$/);
    if (top) {
      inSteps = top[1] === 'steps';
      if (inSteps) { sawSteps = true; if (top[2].trim()) add(n, 'steps: takes its list on the lines below it'); }
      if (top[1] === 'title') title = unquote(top[2].trim());
      continue;
    }
    const m = l.match(/^\s*-\s*\{(.*)\}\s*$/);
    if (!inSteps || !m) { add(n, inSteps ? 'a step is one line: - { id: x, title: ... }' : 'is not `key: value` or a step under steps:'); continue; }
    let checked = false;
    const step = { id: null, title: null, after: [], review_of: null, gate: null, model: null, check: null, line: n };
    for (const part of splitStep(m[1])) {
      const kv = part.match(/^\s*([a-z_]+)\s*:\s*(.*?)\s*$/);
      if (!kv) { add(n, `cannot read "${part.trim()}"`); continue; }
      const [, k, v] = kv;
      if (!KEYS.includes(k)) { add(n, `unknown key "${k}"; a step has ${KEYS.join(', ')}`); continue; }
      if (k === 'after') {
        const list = v.match(/^\[(.*)\]$/);
        step.after = (list ? list[1] : v).split(',').map(s => unquote(s.trim())).filter(Boolean);
      } else {
        // A check is one shell command, a single-line string. A bare [..] or {..} is a list or a map; quote a command that starts with one.
        if (k === 'check') { if (/^[\[{]/.test(v)) { add(n, `step check is not a single-line string: quote the command`); continue; } checked = true; }
        step[k] = unquote(v) || null;
      }
    }
    if (!step.id) add(n, 'step has no id');
    else if (!/^[a-z0-9][a-z0-9-]*$/.test(step.id)) add(n, `step id "${step.id}" is not lowercase letters, digits and dashes`);
    if (!step.title) add(n, `step ${step.id || ''} has no title`.replace('  ', ' '));
    if (checked && !step.check) add(n, `step ${step.id || ''} has a check with no command`.replace('  ', ' '));
    if (step.gate && !GATES.includes(step.gate)) add(n, `gate "${step.gate}" is not owner or ship`);
    steps.push(step);
  }
  if (!sawSteps) add(1, 'has no steps: list');
  if (!title) add(1, 'has no title:');

  const byId = new Map();
  for (const s of steps) {
    if (!s.id) continue;
    if (byId.has(s.id)) add(s.line, `step id "${s.id}" is used twice (first on line ${byId.get(s.id).line})`);
    else byId.set(s.id, s);
  }
  for (const s of steps) {
    for (const a of s.after) {
      if (a === s.id) add(s.line, `step ${s.id} is after itself`);
      else if (!byId.has(a)) add(s.line, `step ${s.id} is after "${a}", which is not a step in this file`);
    }
    if (s.review_of === s.id) add(s.line, `step ${s.id} is a review of itself`);
    else if (s.review_of && !byId.has(s.review_of)) add(s.line, `step ${s.id} is a review of "${s.review_of}", which is not a step in this file`);
  }
  const graph = new Map([...byId.values()].map(s => [s.id, [...s.after, ...(s.review_of ? [s.review_of] : [])].filter(x => x !== s.id && byId.has(x))]));
  const reported = new Set();
  for (const s of byId.values()) {
    const c = findCycle(graph, s.id);
    if (!c) continue;
    const key = [...new Set(c)].sort().join();
    if (!reported.has(key)) { reported.add(key); add(s.line, `steps wait on each other: ${c.join(' -> ')}`); }
  }
  return { title, steps, problems: problems.sort((x, y) => x.line - y.line) };
}

// Reads and checks a pipeline file. Problems come back as { at: "path:line", problem }.
export function readPipeline(space, rel) {
  if (!fs.existsSync(space.file(rel))) return { title: null, steps: [], rel, problems: [{ at: path.dirname(rel), problem: 'a pipeline folder needs a README.md with its steps' }] };
  const text = fs.readFileSync(space.file(rel), 'utf8');
  const p = parsePipeline(text);
  return { ...p, rel, problems: p.problems.map(x => ({ at: `${rel}:${x.line}`, problem: x.problem })) };
}
