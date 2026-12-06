// solos checkpoint [<id>] "<text>" [--next "..."]: record progress. Queues offline.
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob } from '../lib/jobs.mjs';
import { usage } from '../lib/errors.mjs';
import { idAndText, assertHolder } from '../lib/session.mjs';

export const meta = { name: 'checkpoint', summary: 'Records what happened on a job you hold. Works offline.', usage: 'solos checkpoint [<id>] "<text>" [--next "..."]' };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const { id, text } = idAndText(space, exec, args._, { text: true });
  if (!text) usage('A checkpoint needs text.', meta.usage);
  const next = typeof args.flags.next === 'string' ? args.flags.next : null;
  const { pushed } = await transact(space, {
    needsPush: false,
    attempt: () => {
      const job = findJob(space, id); const d = job.data;
      assertHolder(job, exec);
      job.append(exec, null, text).touch();
      if (next) job.set('next', next);
      return { files: [job.save()], message: message('checkpoint', { id, area: d.area, space: space.name, executor: exec, session: d.claim_session }, text) };
    },
  });
  out.set('id', id).set('pushed', pushed);
  if (pushed) {
    out.line(`Checkpoint on ${space.name}/${id} saved and pushed.`);
    out.next(`solos checkpoint ${id} "<what happened>" after the next step`, `solos end ${id} when you stop`);
  } else {
    out.line(`Checkpoint on ${space.name}/${id} saved locally, not pushed (offline).`);
    out.next('solos sync when back online', `solos checkpoint ${id} "<what happened>" after the next step`);
  }
}
