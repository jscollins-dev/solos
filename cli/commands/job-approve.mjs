// solos job approve <id>: the owner accepts a job in review.
import { refuse } from '../lib/errors.mjs';
import { removeClaim } from '../lib/claims.mjs';
import { changeJob } from '../lib/lifecycle.mjs';
import { closeTabs } from '../lib/launch.mjs';
import { assertDecider } from '../lib/route.mjs';
import { listJobs, normalizeId, OPEN_STATUSES } from '../lib/jobs.mjs';
import { assertCommitted } from '../lib/session.mjs';
import { unfinishedIn } from '../lib/pipeline.mjs';
import { isPlanned } from '../lib/allowlist.mjs';

export const meta = { name: 'job approve', summary: 'Owner: accepts a job in review and marks it done.', usage: 'solos job approve <id>' };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  let holder = null;
  // The step check below reads the checkout, and CI reads what is committed: as for job done, they must be the same.
  if (args._[0] && !space.isOwner(exec)) assertCommitted(space, normalizeId(space, args._[0]));
  const { job, pushed } = await changeJob(ctx, args._[0], {
    apply: job => {
      const d = job.data;
      holder = d.claimed_by;
      assertDecider(space, exec, d.review, 'approve it');
      if (d.status !== 'review') refuse(`${d.id} is ${d.status}, not in review.`, 'solos jobs --status review');
      // What job done checked may have changed in review: a step added to the pipeline, or planned and not finished.
      const jobs = listJobs(space);
      const open = jobs.filter(c => c.data.parent === d.id && isPlanned(c.data) && OPEN_STATUSES.includes(c.data.status));
      const why = unfinishedIn(space, d, jobs) || (open.length ? `has open pipeline steps: ${open.map(c => `${c.id} (${c.data.status})`).join(', ')}` : null);
      if (why) refuse(`${d.id} ${why}.`, `Run solos job plan ${d.id} for any step with no job, and finish its steps, then approve. Only ${space.owner} can take the pipeline off: solos job edit ${d.id} --pipeline none.`);
      job.set('status', 'done').release().append(exec, 'approved', d.title).touch(); // who approved stays visible
      return { files: job.relocate(), event: 'approved', text: d.title };
    },
  });
  const d = job.data;
  removeClaim(space.name, d.id);
  const closed = closeTabs(ctx, space, d.id, holder);
  out.set('tabs_closed', closed);
  if (closed) out.line(`Closed ${holder}'s ${d.id} tab.`);
  out.set('id', d.id).set('status', d.status).set('path', job.rel).set('pushed', pushed);
  out.line(`Approved ${space.name}/${d.id}: ${d.title}`).line(`File: ${job.rel}`);
  out.next('solos jobs --status review');
}
