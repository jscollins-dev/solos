// solos job answer <id> "<answer>" [--no-start]: the owner answers. A waiting or blocked job goes back to work, and
// when it is reserved for its asker (solos ask releases the session) that executor is started again to act on it.
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob, normalizeId } from '../lib/jobs.mjs';
import { usage, refuse } from '../lib/errors.mjs';
import { startExecutor } from '../lib/launch.mjs';
import { assertDecider } from '../lib/route.mjs';
import { assertModelChoice } from '../lib/models.mjs';

export const meta = { name: 'job answer', summary: 'Owner only: answers a question on a job and starts its agent again.', usage: 'solos job answer <id> "<answer>" [--model m [--expensive]] [--no-start]', booleans: ['no-start', 'headless', 'no-rex', 'expensive'] };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const text = args._.slice(1).join(' ').trim();
  if (!args._[0] || !text) usage('Answer needs a job id and the answer.', meta.usage);
  const id = normalizeId(space, args._[0]);
  const model = typeof args.flags.model === 'string' ? args.flags.model : null; // kept on the job
  if (model) assertModelChoice(space, exec, model, args.flags);
  const { pushed, result } = await transact(space, {
    needsPush: true,
    attempt: () => {
      const job = findJob(space, id); const d = job.data;
      assertDecider(space, exec, d.waiting_on, 'answer it'); // after the pull, so a stale checkout still sees the job
      if (model) job.set('model', model);
      job.append(exec, 'answer', text).touch();
      // Not in the transition table for unclaimed jobs: a released waiting job has nobody to work it, so it reopens.
      if (d.status === 'waiting' || d.status === 'blocked')
        job.set('status', job.claimed ? 'in-progress' : 'open').set('waiting_on', 'none').set('next', `Act on the answer: ${text}`);
      return { job, files: [job.save()], message: message('answered', { id, area: d.area, space: space.name, executor: exec, session: 'none', for: job.claimed ? d.claimed_by : null }, text) };
    },
  });
  const d = result.job.data;
  const reserved = result.job.claimed && d.claim_session === 'handoff';
  out.set('id', id).set('pushed', pushed).set('status', d.status).set('reserved_for', reserved ? d.claimed_by : null);
  out.line(`Answered ${space.name}/${id}. Status: ${d.status}${result.job.claimed ? `, ${reserved ? 'reserved for' : 'held by'} ${d.claimed_by}` : ''}.`);
  if (reserved && !args.flags['no-start']) return startExecutor(ctx, space, id, d.claimed_by, { mode: args.flags.headless ? 'headless' : 'interactive', noRex: !!args.flags['no-rex'],
    why: `${exec} answered your question: "${text}". Act on it and carry on with the job.` });
  out.next(reserved ? `solos job work ${id} to start ${d.claimed_by} on it` : result.job.claimed ? `${d.claimed_by} picks it up with solos resume ${id}` : `solos job work ${id} or solos start ${id} to work on it`);
}
