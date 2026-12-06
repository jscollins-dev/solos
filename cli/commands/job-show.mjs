// solos job show <id>: print the job file.
import fs from 'node:fs';
import { findJob } from '../lib/jobs.mjs';
import { refresh } from '../lib/session.mjs';

export const meta = { name: 'job show', summary: 'Prints a job file.', usage: 'solos job show <id>', freezeCheck: false };

export async function run(ctx) {
  if (!ctx.args.flags.local) refresh(ctx.space); // best effort: show the latest state; --local reads the checkout as is
  const { args, out } = ctx; const space = ctx.space;
  const job = findJob(space, args._[0]);
  out.set('job', job.data).set('path', job.rel).set('body', job.body);
  out.line(`File: ${job.rel}\n`).line(fs.readFileSync(job.path, 'utf8').replace(/\s*$/, ''));
  out.next(job.claimed ? `solos context ${job.id}` : job.data.status === 'open' ? `solos start ${job.id}` : `solos jobs --open`);
}
