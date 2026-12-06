// solos ask [<id>] "<question>": the holder asks the owner and stops. The job waits, reserved for the asker;
// the owner's solos job answer starts it again with the answer, so nobody types into an idle session.
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob, assertTransition } from '../lib/jobs.mjs';
import { usage } from '../lib/errors.mjs';
import { supervisor } from '../lib/route.mjs';
import { idAndText, assertHolder, removeClaim } from '../lib/session.mjs';

export const meta = { name: 'ask', summary: 'Asks the owner a question; the job waits for the answer.', usage: 'solos ask [<id>] "<question>"' };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const { id, text } = idAndText(space, exec, args._, { text: true });
  if (!text) usage('Ask needs a question.', meta.usage);
  let to = space.owner;
  const { pushed } = await transact(space, {
    needsPush: true,
    attempt: () => {
      const job = findJob(space, id); const d = job.data;
      assertHolder(job, exec);
      assertTransition(d.status, 'waiting');
      to = supervisor(space, job);
      job.set('status', 'waiting').set('waiting_on', to).set('next', `Answer: ${text}`).append(exec, 'question', text)
        .claim(exec, 'handoff', d.claimed_at).touch(); // keeps claimed_at, so resume still shows everything since the claim
      return { files: [job.save()], message: message('asked', { id, area: d.area, space: space.name, executor: exec, session: d.claim_session, for: to }, text) };
    },
  });
  out.set('id', id).set('pushed', pushed).set('waiting_on', to);
  removeClaim(space.name, id);
  out.line(`${space.name}/${id} is waiting on ${to} and stays reserved for you.`);
  out.next(`stop here: do not wait or poll. When ${to} answers, solos starts you again on this job and the answer is in solos context`);
}
