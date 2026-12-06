// Models: each executor lists the short names it accepts ("models"), its default ("model"), and which are
// expensive. Expensive models are never a default, only the owner may choose one and only with --expensive,
// and at most max_jobs (default 1) active jobs may use one at a time. Launch entries take the id through {model}.
import { refuse } from './errors.mjs';
import { listJobs, OPEN_STATUSES } from './jobs.mjs';

export function modelTable(entry) {
  return Object.fromEntries(Object.entries(entry?.models || {}).map(([k, v]) => [k, typeof v === 'string' ? { id: v } : v]));
}

// A model name as the space's executors know it: { name, expensive, max_jobs }. Refuses an unknown name.
export function spaceModel(space, name) {
  const hits = Object.values(space.executors).map(e => modelTable(e)[name]).filter(Boolean);
  if (!hits.length) {
    const all = [...new Set(Object.values(space.executors).flatMap(e => Object.keys(modelTable(e))))];
    refuse(`No executor in ${space.name} has a model "${name}".`, `Models: ${all.join(', ') || 'none listed in executors.json'}.`, 2);
  }
  return { name, expensive: hits.some(m => m.expensive), max_jobs: Math.min(...hits.map(m => m.max_jobs ?? 1)) };
}

// Choosing a model for a job (job new, job edit, job work --model). "none" means the executor's default.
export function assertModelChoice(space, exec, name, flags) {
  if (name === 'none') return null;
  const m = spaceModel(space, name);
  if (m.expensive) {
    space.assertOwner(exec, `choose ${name}, an expensive model`);
    if (!flags.expensive) refuse(`${name} is an expensive model.`, `Add --expensive to confirm you want it for this job.`);
  }
  return m;
}

// The model a start of `by` on `job` uses: the job's, else the executor's default. Returns { name, id } or null.
export function launchModel(space, by, entry, job) {
  const table = modelTable(entry);
  const own = job.data.model && job.data.model !== 'none' ? job.data.model : null;
  const name = own || entry.model || null;
  if (!name) return null;
  const m = table[name];
  if (!m) refuse(`${by} has no model "${name}".`, `Its models: ${Object.keys(table).join(', ') || 'none'}. Change it with solos job edit ${job.id} --model <name>.`, 2);
  if (m.expensive) {
    if (!own) refuse(`${by}'s default model ${name} is marked expensive.`, 'Expensive models are never a default: change "model" in executors.json.');
    const max = m.max_jobs ?? 1;
    const using = listJobs(space).filter(j => j.id !== job.id && j.claimed && OPEN_STATUSES.includes(j.data.status) && j.data.model === name);
    if (using.length >= max) refuse(`${name} is already in use on ${using.map(j => j.id).join(', ')} (at most ${max} at a time).`, `Wait for it to finish, or pick another model: solos job edit ${job.id} --model <name>.`);
  }
  return { name, id: m.id, expensive: !!m.expensive };
}

export const usesModel = entry => ['interactive', 'headless'].some(m => (entry?.[m] || []).some(a => a.includes('{model}')));
