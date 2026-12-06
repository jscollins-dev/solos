// solos answer <id> "<answer>": the owner answers. A waiting or blocked job goes back to work.
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob, normalizeId } from '../lib/jobs.mjs';
import { usage, refuse } from '../lib/errors.mjs';

export const meta = { name: 'answer', summary: 'Owner only: answers a question on a job.', usage: 'solos answer <id> "<answer>"' };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  if (!space.isOwner(exec)) refuse(`Only ${space.owner} can answer.`, `Leave a note instead: solos note <id> "<text>".`);
  const text = args._.slice(1).join(' ').trim();
  if (!args._[0] || !text) usage('Answer needs a job id and the answer.', meta.usage);
  const id = normalizeId(space, args._[0]);
  const { pushed, result } = await transact(space, {
    needsPush: true,
    attempt: () => {
      const job = findJob(space, id); const d = job.data;
      job.append(exec, 'answer', text).touch();
      // Not in the transition table for unclaimed jobs: a released waiting job has nobody to work it, so it reopens.
      if (d.status === 'waiting' || d.status === 'blocked')
        job.set('status', job.claimed ? 'in-progress' : 'open').set('waiting_on', 'none').set('next', `Act on the answer: ${text}`);
      return { job, files: [job.save()], message: message('answered', { id, area: d.area, space: space.name, executor: exec, session: 'none' }, text) };
    },
  });
  const d = result.job.data;
  out.set('id', id).set('pushed', pushed).set('status', d.status);
  out.line(`Answered ${space.name}/${id}. Status: ${d.status}${result.job.claimed ? `, held by ${d.claimed_by}` : ''}.`);
  out.next(result.job.claimed ? `${d.claimed_by} picks it up with solos resume ${id}` : `solos start ${id} to work on it`);
}
