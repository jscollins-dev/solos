// depends_on: the jobs in the same space a job waits for (spec: "Dependencies"). A job is ready when every
// dependency is done. A dropped or missing dependency never will be, so the job is stuck until the owner acts.
// review_of: the job a review looks at. A review is ready once that job is in review or done (the work exists).
import { listJobs, normalizeId } from './jobs.mjs';
import { refuse, usage } from './errors.mjs';
import { escapeRe } from './frontmatter.mjs';

// The ids in a depends_on value: "T3, T4" or "none".
export const depIds = data => (data?.depends_on || 'none').split(',').map(s => s.trim()).filter(s => s && s !== 'none');
// The job a review looks at, or null.
export const reviewOf = data => (data?.review_of && data.review_of.trim() !== 'none' ? data.review_of.trim() : null);
// Every job this one waits for, for cycle checks: a review of work that waits on the review would never start.
export const waitIds = data => [...depIds(data), ...(reviewOf(data) ? [reviewOf(data)] : [])];
const dead = s => s === 'dropped' || s === 'missing';

// id -> status for every job in the space, for readiness without reading files again.
export const statusMap = jobs => new Map(jobs.map(j => [j.id, j.data.status]));

// The one readiness rule (next, start, job work, jobs, job show, inbox):
// { deps: [{ id, status }], reviewed: { id, status, review: true } or null, waiting: what is not there yet, ready, stuck }.
// A missing job has status "missing".
export function readiness(data, statuses) {
  const deps = depIds(data).map(id => ({ id, status: statuses.get(id) || 'missing' }));
  const r = reviewOf(data);
  const reviewed = r ? { id: r, status: statuses.get(r) || 'missing', review: true } : null;
  const waiting = [...deps.filter(d => d.status !== 'done'), ...(reviewed && !['review', 'done'].includes(reviewed.status) ? [reviewed] : [])];
  return { deps, reviewed, waiting, ready: !waiting.length, stuck: waiting.some(d => dead(d.status)) };
}

export const depList = deps => deps.map(d => `${d.id} (${d.status}${d.review ? ', the work it reviews' : ''})`).join(', ');

// One line for people: why a job is not ready, or null when it is.
export function notReadyText(id, r) {
  if (r.ready) return null;
  if (r.stuck) return `${id} is stuck: it depends on ${depList(r.waiting.filter(d => dead(d.status)))}, which will never be done.`;
  return `${id} is not ready: it waits on ${depList(r.waiting)}.`;
}

export function stuckFix(space, id, r) {
  const dropped = r.waiting.filter(d => d.status === 'dropped').map(d => d.id);
  const flag = r.waiting.some(d => dead(d.status) && !d.review) ? '--depends-on <ids>|none' : '--review-of <id>|none';
  return `${space.owner} edits its dependencies (solos job edit ${id} ${flag})` +
    (dropped.length ? ` or reopens ${dropped.join(', ')} (solos job reopen ${dropped[0]} "<why>").` : '.');
}

// Refuses to start a job whose dependencies are not all done (or, for a review, whose work is not there yet).
export function assertReady(space, job, jobs = listJobs(space)) {
  const r = readiness(job.data, statusMap(jobs));
  if (r.ready) return;
  refuse(notReadyText(job.id, r), r.stuck ? stuckFix(space, job.id, r) : `Pick another job (solos jobs --ready), or wait for those; ${space.owner} can change them with solos job edit ${job.id} --depends-on or --review-of.`);
}

// A cycle through `start` in graph (id -> ids), as [start, ..., start], or null.
export function findCycle(graph, start) {
  const seen = new Set();
  const walk = (id, trail) => {
    if (id === start) return trail;
    if (seen.has(id)) return null;
    seen.add(id);
    for (const d of graph.get(id) || []) { const c = walk(d, [...trail, d]); if (c) return c; }
    return null;
  };
  for (const d of graph.get(start) || []) { const c = walk(d, [start, d]); if (c) return c; }
  return null;
}

// Refuses when giving `self` these fields (depends_on, review_of) would make it wait on itself through others.
function assertNoCycle(jobs, self, fields) {
  const graph = new Map(jobs.map(j => [j.id, waitIds(j.id === self ? { ...j.data, ...fields } : j.data)]));
  const c = findCycle(graph, self);
  if (c) refuse(`That makes a cycle: ${c.join(' -> ')}.`, `Leave ${c[1]} out, or change its dependencies first.`);
}

// Turns --depends-on values ("T3,T4", repeated flags, "none") into ids, refusing unknown jobs, other spaces,
// the job itself and cycles. `self` is the job being edited (none for a new job, which nothing can depend on yet).
export function resolveDeps(space, raw, self = null) {
  const words = [].concat(raw).flatMap(v => {
    if (v === true) usage('--depends-on needs job ids, or none.', 'For example --depends-on T12,T13.');
    return String(v).split(',');
  }).map(s => s.trim()).filter(Boolean);
  if (words.includes('none')) {
    if (words.length > 1) usage('--depends-on is either job ids or none, not both.');
    return [];
  }
  if (!words.length) usage('--depends-on needs job ids, or none.', 'For example --depends-on T12,T13.');
  const jobs = listJobs(space);
  const known = new Set(jobs.map(j => j.id));
  const ids = [...new Set(words.map(w => normalizeId(space, w)))];
  for (const id of ids) {
    if (id === self) refuse(`${self} cannot depend on itself.`, 'Leave it out of --depends-on.');
    if (!known.has(id)) refuse(`No job ${id} in ${space.name}.`, '`solos jobs` lists jobs; a job depends only on jobs in its own space.');
  }
  if (self) assertNoCycle(jobs, self, { depends_on: depValue(ids) });
  return ids;
}

export const depValue = ids => ids.length ? ids.join(', ') : 'none';

// Turns --review-of (one id, or none) into an id or 'none', refusing unknown jobs, other spaces, the job itself and cycles.
export function resolveReviewOf(space, raw, self = null) {
  if (raw === true || Array.isArray(raw)) usage('--review-of needs one job id, or none.', 'For example --review-of T12.');
  if (String(raw).trim() === 'none') return 'none';
  const id = normalizeId(space, raw);
  if (id === self) refuse(`${self} cannot review itself.`, 'Name the job whose work it reviews.');
  const jobs = listJobs(space);
  if (!jobs.some(j => j.id === id)) refuse(`No job ${id} in ${space.name}.`, '`solos jobs` lists jobs; a review is of a job in its own space.');
  if (self) assertNoCycle(jobs, self, { review_of: id });
  return id;
}

// Whether exec worked on a job: it holds or held the claim (or a reservation), as the file shows: claimed_by, history
// lines it wrote as holder (checkpoints, done, questions, handoffs), and lines that name it (reserved, handoff, taken).
export function workedOn(job, exec) {
  if (job.data.claimed_by === exec) return true;
  const forExec = new RegExp(`^for ${escapeRe(exec)}( |,|$)`);
  return job.body.split('\n').some(l => {
    const m = l.match(/^- \d{4}-\d\d-\d\d \d\d:\d\d (\S+)(?: \(([^)]*)\))?: (.*)$/);
    if (!m) return false;
    const [, who, kind = '', text] = m;
    if (who === exec && (['', 'done', 'question'].includes(kind) || kind.startsWith('handoff to '))) return true;
    return kind === `handoff to ${exec}` || (['reserved', 'taken'].includes(kind) && forExec.test(text));
  });
}

// A review is done by someone other than whoever did the work. The owner is exempt.
export function assertOtherWorker(space, job, exec, jobs = listJobs(space)) {
  const r = reviewOf(job.data);
  if (!r || space.isOwner(exec)) return;
  const work = jobs.find(j => j.id === r);
  if (work && workedOn(work, exec))
    refuse(`${job.id} reviews ${r}, which ${exec} worked on; a review needs a different worker.`, `Pick another job (solos jobs --ready); another executor takes ${job.id}.`);
}
