// solos job take <id> "<why>" [--to <executor>]: the owner moves a claim to themself, or reserves it for another executor.
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob, normalizeId, CLAIMABLE } from '../lib/jobs.mjs';
import { nowIso } from '../lib/config.mjs';
import { usage, refuse } from '../lib/errors.mjs';
import { newSession } from '../lib/claims.mjs';
import { writeClaim } from '../lib/session.mjs';

export const meta = { name: 'job take', summary: 'Owner only: moves a job\'s claim to you or to --to.', usage: 'solos job take <id> "<why>" [--to <executor>]' };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  if (!space.isOwner(exec)) refuse(`Only ${space.owner} can take a job.`, 'Leave the holder a note: solos note <id> "<text>", or solos who to see who holds what.');
  const why = args._.slice(1).join(' ').trim();
  if (!args._[0] || !why) usage('Take needs a job id and a reason.', meta.usage);
  const id = normalizeId(space, args._[0]);
  const to = typeof args.flags.to === 'string' && args.flags.to !== exec ? args.flags.to : null;
  const session = to ? 'handoff' : newSession(); const at = nowIso();
  const { pushed, result } = await transact(space, {
    needsPush: true,
    attempt: () => {
      const job = findJob(space, id); const d = job.data;
      if (!CLAIMABLE.includes(d.status))
        refuse(`${id} is ${d.status}; only ${CLAIMABLE.join(', ')} jobs can be claimed.`, d.status === 'open' ? `solos start ${id}` : `solos job reopen ${id} "<why>" first.`);
      if (to) space.assertCanClaim(to, d.area);
      const from = job.claimed ? d.claimed_by : 'nobody';
      job.append(exec, 'taken', `${to ? `for ${to}` : 'by the owner'}, from ${from}: ${why}`).claim(to || exec, session, at).touch();
      return { job, from, files: [job.save()], message: message('taken', { id, area: d.area, space: space.name, executor: exec, session }, why) };
    },
  });
  if (!to) writeClaim(space.name, { id, space: space.name, executor: exec, session, claimed_at: at });
  out.set('id', id).set('pushed', pushed).set('claimed_by', to || exec).set('from', result.from);
  out.line(`${space.name}/${id} taken from ${result.from}; ${to ? `reserved for ${to}` : 'you hold it'}.`);
  out.next(to ? `${to} runs: solos start ${id}` : `solos resume ${id}`);
}
