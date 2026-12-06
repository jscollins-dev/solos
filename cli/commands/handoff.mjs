// solos handoff [<id>] --to <executor> "<where it stands>": reserve a job you hold for another executor.
// The target accepts it with `solos start <id>`.
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob } from '../lib/jobs.mjs';
import { nowIso } from '../lib/config.mjs';
import { usage } from '../lib/errors.mjs';
import { assertOtherWorker } from '../lib/deps.mjs';
import { idAndText, assertHolder, removeClaim } from '../lib/session.mjs';

export const meta = { name: 'handoff', summary: 'Hands a job you hold to another executor.', usage: 'solos handoff [<id>] --to <executor> "<where it stands>"' };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const to = args.flags.to;
  if (typeof to !== 'string') usage('Handoff needs a target.', meta.usage);
  const { id, text } = idAndText(space, exec, args._, { text: true });
  if (!text) usage('Say where the job stands.', meta.usage);
  if (to === exec) usage('You already hold it.', 'Pass another executor to --to.');
  const { pushed } = await transact(space, {
    needsPush: true,
    attempt: () => {
      const job = findJob(space, id); const d = job.data;
      assertHolder(job, exec);
      space.assertCanClaim(to, d.area);
      assertOtherWorker(space, job, to);
      const session = d.claim_session;
      job.append(exec, `handoff to ${to}`, text).claim(to, 'handoff', nowIso()).touch();
      return { files: [job.save()], message: message('handoff', { id, area: d.area, space: space.name, executor: exec, session, for: to }, `to ${to}: ${text}`) };
    },
  });
  removeClaim(space.name, id);
  out.set('id', id).set('to', to).set('pushed', pushed);
  out.line(`${space.name}/${id} is reserved for ${to}. You no longer hold it.`);
  out.next(`${to} runs: solos start ${id}`, 'solos next to pick up another job');
}
