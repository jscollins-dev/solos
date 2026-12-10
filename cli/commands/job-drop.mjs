// solos job drop <id> "<why>": stop a job for good (the owner can reopen it).
import { assertTransition } from '../lib/jobs.mjs';
import { usage } from '../lib/errors.mjs';
import { removeClaim } from '../lib/claims.mjs';
import { changeJob, assertHolderOrOwner } from '../lib/lifecycle.mjs';
import { closeTabs } from '../lib/launch.mjs';
import { isPlanned } from '../lib/allowlist.mjs';

export const meta = { name: 'job drop', summary: 'Drops a job, with the reason.', usage: 'solos job drop <id> "<why>"' };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const why = args._.slice(1).join(' ').trim();
  if (!args._[0] || !why) usage('Say why the job is dropped.', meta.usage);
  let holder = null;
  const { job, pushed } = await changeJob(ctx, args._[0], {
    apply: job => {
      assertHolderOrOwner(space, job, exec, 'drop it');
      // A dropped step still counts as planned, so dropping one is how its gate would be skipped.
      if (isPlanned(job.data)) space.assertOwner(exec, `drop ${job.id}, planned from step ${job.data.step}`);
      holder = job.claimed ? job.data.claimed_by : null;
      assertTransition(job.data.status, 'dropped');
      job.set('status', 'dropped').release().append(exec, 'dropped', why).touch();
      return { files: job.relocate(), event: 'dropped', text: why };
    },
  });
  const d = job.data;
  removeClaim(space.name, d.id);
  // The owner dropping an agent's job closes its tab; an agent dropping its own job is still running in it.
  const closed = holder && holder !== exec && space.isOwner(exec) ? closeTabs(ctx, space, d.id, holder) : 0;
  out.set('tabs_closed', closed);
  if (closed) out.line(`Closed ${holder}'s ${d.id} tab.`);
  out.set('id', d.id).set('status', d.status).set('path', job.rel).set('pushed', pushed);
  out.line(`Dropped ${space.name}/${d.id}: ${d.title}`).line(`File: ${job.rel}`);
  out.next('solos jobs --open', `${space.owner} can undo it: solos job reopen ${d.id} "<why>"`);
}
