// solos next [--area <area>]: claim the best open job this executor may take.
// Best = priority (1 first), then oldest `updated`, then lowest id. A lost claim race moves on to the next candidate.
import { listJobs } from '../lib/jobs.mjs';
import { readiness, statusMap, assertOtherWorker } from '../lib/deps.mjs';
import { refuse, SolosError } from '../lib/errors.mjs';
import { refresh, claimJob, printClaim } from '../lib/session.mjs';

// A review of work this executor did is not its to take, so next skips it rather than refusing.
const otherWorker = (space, j, exec, jobs) => { try { assertOtherWorker(space, j, exec, jobs); return true; } catch { return false; } };

export const meta = { name: 'next', summary: 'Claims the best open job you may take.', usage: 'solos next [--area <area>]' };
const TRIES = 3;

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const area = typeof args.flags.area === 'string' ? args.flags.area : null;
  if (area) space.assertArea(area);
  refresh(space);
  const num = j => Number(j.id.slice(space.prefix.length));
  const jobs = listJobs(space); const statuses = statusMap(jobs);
  const candidates = jobs
    .filter(j => j.data.status === 'open' && !j.claimed && (!area || j.data.area === area) && space.canClaim(exec, j.data.area) && readiness(j.data, statuses).ready && otherWorker(space, j, exec, jobs))
    .sort((a, b) => a.data.priority.localeCompare(b.data.priority) || a.data.updated.localeCompare(b.data.updated) || num(a) - num(b));
  let lost = 0;
  for (const job of candidates) {
    try {
      printClaim(out, space, await claimJob(space, exec, job.id));
      return;
    } catch (e) {
      if (!(e instanceof SolosError) || e.code !== 1) throw e;
      if (++lost === TRIES) refuse(`Lost the claim race ${TRIES} times in a row.`, 'Run `solos next` again.');
    }
  }
  out.set('id', null);
  out.line(`Nothing to do${area ? ` in ${area}` : ''}: no open, unclaimed, ready job you may claim in ${space.name}.`);
  out.next('solos jobs to see all jobs', 'solos job new --area <area> "<title>" to add one');
}
