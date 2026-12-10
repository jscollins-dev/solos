// solos job show <id>: print the job file.
import fs from 'node:fs';
import { findJob, listJobs, released } from '../lib/jobs.mjs';
import { readiness, statusMap, depList, notReadyText, stuckFix } from '../lib/deps.mjs';
import { refresh } from '../lib/session.mjs';

export const meta = { name: 'job show', summary: 'Prints a job file.', usage: 'solos job show <id>', freezeCheck: false };

export async function run(ctx) {
  if (!ctx.args.flags.local) refresh(ctx.space); // best effort: show the latest state; --local reads the checkout as is
  const { args, out } = ctx; const space = ctx.space;
  const job = findJob(space, args._[0]);
  const r = readiness(job.data, statusMap(listJobs(space)));
  const finished = ['done', 'dropped'].includes(job.data.status);
  out.set('job', job.data).set('path', job.rel).set('body', job.body).set('depends_on', r.deps).set('review_of', r.reviewed && { id: r.reviewed.id, status: r.reviewed.status }).set('ready', r.ready).set('stuck', r.stuck);
  const run = released(space, job);
  out.set('released', run);
  out.line(`File: ${job.rel}`);
  if (run) out.line(job.data.run ? 'Released to the runner (solos job go).' : `Released to the runner with its parent ${job.data.parent}.`);
  if (r.deps.length) out.line(`Depends on: ${depList(r.deps)}`);
  if (r.reviewed) out.line(`Review of: ${r.reviewed.id} (${r.reviewed.status})`);
  if (!finished && !r.ready) out.line(notReadyText(job.id, r) + (r.stuck ? ` ${stuckFix(space, job.id, r)}` : ''));
  // A parent lists its children (planned from a pipeline or made by hand) with their status.
  const num = j => Number(j.id.slice(space.prefix.length));
  const children = listJobs(space).filter(j => j.data.parent === job.id).sort((a, b) => num(a) - num(b));
  out.set('children', children.map(c => ({ id: c.id, title: c.data.title, status: c.data.status, step: c.data.step || 'none', holder: c.data.claimed_by })));
  if (children.length) out.line(`Children (${children.filter(c => c.data.status === 'done').length} of ${children.length} done):`);
  for (const c of children) out.line(`  ${c.id.padEnd(7)} ${c.data.status.padEnd(11)} ${c.data.step && c.data.step !== 'none' ? `${c.data.step}: ` : ''}${c.data.title}${c.claimed ? `   (${c.data.claimed_by})` : ''}`);
  out.line('').line(fs.readFileSync(job.path, 'utf8').replace(/\s*$/, ''));
  out.next(!finished && r.stuck ? `solos job edit ${job.id} --depends-on <ids>|none, or --review-of <id>|none` : job.claimed ? `solos context ${job.id}` : job.data.status === 'open' ? `solos start ${job.id}` : `solos jobs --open`);
}
