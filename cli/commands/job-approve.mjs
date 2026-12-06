// solos job approve <id>: the owner accepts a job in review.
import { refuse } from '../lib/errors.mjs';
import { removeClaim } from '../lib/claims.mjs';
import { changeJob } from '../lib/lifecycle.mjs';
import { closeTabs } from '../lib/launch.mjs';

export const meta = { name: 'job approve', summary: 'Owner: accepts a job in review and marks it done.', usage: 'solos job approve <id>' };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  space.assertOwner(exec, 'approve jobs');
  let holder = null;
  const { job, pushed } = await changeJob(ctx, args._[0], {
    apply: job => {
      const d = job.data;
      holder = d.claimed_by;
      if (d.status !== 'review') refuse(`${d.id} is ${d.status}, not in review.`, 'solos jobs --status review');
      job.set('status', 'done').release().touch();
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
