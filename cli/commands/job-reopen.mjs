// solos job reopen <id> "<why>": the owner brings back a done or dropped job.
import { refuse, usage } from '../lib/errors.mjs';
import { changeJob } from '../lib/lifecycle.mjs';

export const meta = { name: 'job reopen', summary: 'Owner: reopens a done or dropped job.', usage: 'solos job reopen <id> "<why>"' };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const why = args._.slice(1).join(' ').trim();
  if (!args._[0] || !why) usage('Say why the job is reopened.', meta.usage);
  space.assertOwner(exec, 'reopen jobs');
  const { job, pushed } = await changeJob(ctx, args._[0], {
    apply: job => {
      const d = job.data;
      if (!['done', 'dropped'].includes(d.status)) refuse(`${d.id} is ${d.status}, not done or dropped.`, `solos job show ${d.id}`);
      job.set('status', 'open').append(exec, 'reopened', why).touch();
      return { files: job.relocate(), event: 'reopened', text: why };
    },
  });
  const d = job.data;
  out.set('id', d.id).set('status', d.status).set('path', job.rel).set('pushed', pushed);
  out.line(`Reopened ${space.name}/${d.id}: ${d.title}`).line(`File: ${job.rel}`);
  out.next(`solos start ${d.id}`);
}
