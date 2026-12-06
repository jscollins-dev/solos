// depends_on: the jobs in the same space a job waits for (spec: "Dependencies"). A job is ready when every
// dependency is done. A dropped or missing dependency never will be, so the job is stuck until the owner acts.
import { listJobs, normalizeId } from './jobs.mjs';
import { refuse, usage } from './errors.mjs';

// The ids in a depends_on value: "T3, T4" or "none".
export const depIds = data => (data?.depends_on || 'none').split(',').map(s => s.trim()).filter(s => s && s !== 'none');

// id -> status for every job in the space, for readiness without reading files again.
export const statusMap = jobs => new Map(jobs.map(j => [j.id, j.data.status]));

// { deps: [{ id, status }], ready, stuck, waiting: deps not done }. A missing job has status "missing".
export function readiness(data, statuses) {
  const deps = depIds(data).map(id => ({ id, status: statuses.get(id) || 'missing' }));
  const waiting = deps.filter(d => d.status !== 'done');
  return { deps, waiting, ready: !waiting.length, stuck: waiting.some(d => d.status === 'dropped' || d.status === 'missing') };
}

export const depList = deps => deps.map(d => `${d.id} (${d.status})`).join(', ');

// One line for people: why a job is not ready, or null when it is.
export function notReadyText(id, r) {
  if (r.ready) return null;
  if (r.stuck) {
    const dead = r.waiting.filter(d => d.status === 'dropped' || d.status === 'missing');
    return `${id} is stuck: it depends on ${depList(dead)}, which will never be done.`;
  }
  return `${id} is not ready: it waits on ${depList(r.waiting)}.`;
}

export function stuckFix(space, id, r) {
  const dropped = r.waiting.filter(d => d.status === 'dropped').map(d => d.id);
  return `${space.owner} edits its dependencies (solos job edit ${id} --depends-on <ids>|none)` +
    (dropped.length ? ` or reopens ${dropped.join(', ')} (solos job reopen ${dropped[0]} "<why>").` : '.');
}

// Refuses to start a job whose dependencies are not all done.
export function assertReady(space, job, jobs = listJobs(space)) {
  const r = readiness(job.data, statusMap(jobs));
  if (r.ready) return;
  refuse(notReadyText(job.id, r), r.stuck ? stuckFix(space, job.id, r) : `Pick another job (solos jobs --ready), or wait for those to be done; ${space.owner} can change them with solos job edit ${job.id} --depends-on.`);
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
  if (self) {
    const graph = new Map(jobs.map(j => [j.id, depIds(j.data)]));
    graph.set(self, ids);
    const c = findCycle(graph, self);
    if (c) refuse(`That makes a cycle: ${c.join(' -> ')}.`, `Leave ${c[1]} out, or change its dependencies first.`);
  }
  return ids;
}

export const depValue = ids => ids.length ? ids.join(', ') : 'none';
