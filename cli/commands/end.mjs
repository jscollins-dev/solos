// solos end [<id>]: stop work and release the claim. Refused until the holder has left a trace of this session.
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob } from '../lib/jobs.mjs';
import { refuse } from '../lib/errors.mjs';
import { idAndText, assertHolder, sinceClaim, escapeRe, removeClaim, assertCommitted } from '../lib/session.mjs';

export const meta = { name: 'end', summary: 'Releases a job you hold, after at least one checkpoint.', usage: 'solos end [<id>]' };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const { id } = idAndText(space, exec, args._);
  if (!space.isOwner(exec)) assertCommitted(space, id);
  const { pushed, result } = await transact(space, {
    needsPush: true,
    attempt: () => {
      const job = findJob(space, id); const d = job.data;
      assertHolder(job, exec);
      const mine = new RegExp(`^- \\S+ \\S+ ${escapeRe(exec)}( \\((note|question)\\))?: `);
      if (!sinceClaim(space, job).some(l => mine.test(l)))
        refuse(`You have not recorded anything on ${id} since you claimed it.`, `solos checkpoint ${id} "<where it stands>", then solos end ${id}.`);
      const session = d.claim_session;
      job.release().touch();
      if (d.status === 'in-progress') job.set('status', 'open');
      return { job, files: [job.save()], message: message('released', { id, area: d.area, space: space.name, executor: exec, session }) };
    },
  });
  removeClaim(space.name, id);
  const d = result.job.data;
  out.set('id', id).set('pushed', pushed).set('status', d.status);
  out.line(`Released ${space.name}/${id}. Status: ${d.status}.`);
  out.next('solos next to pick up another job');
}
