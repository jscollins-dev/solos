// solos job answer <id> "<answer>" [--no-start]: the owner answers. A waiting or blocked job goes back to work, and
// when it is reserved for its asker (solos ask releases the session) that executor is started again to act on it.
// --relayed-from <owner>: a relay executor (space.json relays) records the owner's answer given elsewhere, such as a
// chat; the history and the Relayed-for: trailer say both who answered and who wrote it down. Answers only.
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob, normalizeId } from '../lib/jobs.mjs';
import { usage, refuse } from '../lib/errors.mjs';
import { startExecutor } from '../lib/launch.mjs';
import { assertDecider, isFor } from '../lib/route.mjs';
import { assertModelChoice } from '../lib/models.mjs';

export const meta = { name: 'job answer', summary: 'Owner (or the orchestrator it is routed to): answers a question and starts the agent again. A relay records the owner\'s answer with --relayed-from.', usage: 'solos job answer <id> "<answer>" [--model m [--expensive]] [--no-start] [--relayed-from <owner>]', booleans: ['no-start', 'headless', 'no-rex', 'expensive'] };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const text = args._.slice(1).join(' ').trim();
  if (!args._[0] || !text) usage('Answer needs a job id and the answer.', meta.usage);
  const id = normalizeId(space, args._[0]);
  const model = typeof args.flags.model === 'string' ? args.flags.model : null; // kept on the job
  if (model) assertModelChoice(space, exec, model, args.flags);
  const relayed = typeof args.flags['relayed-from'] === 'string' ? args.flags['relayed-from'] : null;
  if (relayed) {
    if (!space.isOwner(relayed)) refuse(`Only ${space.owner}'s answers can be relayed, not ${relayed}'s.`, `--relayed-from ${space.owner}`);
    if (!space.isRelay(exec)) refuse(`${exec} is not a relay in ${space.name}.`, `${space.owner} lists relays in space.json ("relays"); until then ${space.owner} answers with solos job answer.`);
    if (model) refuse('A relayed answer cannot choose a model.', `${space.owner} sets it: solos job edit ${id} --model <m>.`);
  }
  const { pushed, result } = await transact(space, {
    needsPush: true,
    attempt: () => {
      const job = findJob(space, id); const d = job.data;
      if (relayed) {
        if (!['waiting', 'blocked'].includes(d.status) || !isFor(space, d.waiting_on, space.owner))
          refuse(`${id} is not waiting on ${space.owner}${d.waiting_on && d.waiting_on !== 'none' ? ` (it waits on ${d.waiting_on})` : ''}.`, 'A relay records only answers to questions put to the owner.');
      } else assertDecider(space, exec, d.waiting_on, 'answer it'); // after the pull, so a stale checkout still sees the job
      // A holder never answers its own job: a question it answers itself was never put to anyone. A relay records the
      // owner's words, so a relayed answer is not refused here. (The gate's count restarts only for the supervisor or
      // the owner, spec: "The gate".)
      if (!relayed && !space.isOwner(exec) && job.heldBy(exec)) refuse(`${exec} holds ${id}, so it cannot answer it.`, `${space.owner} answers it: solos job answer ${id} "<answer>".`);
      if (model) job.set('model', model);
      job.append(exec, 'answer', relayed ? `relayed from ${relayed}: ${text}` : text).touch();
      // Not in the transition table for unclaimed jobs: a released waiting job has nobody to work it, so it reopens.
      if (d.status === 'waiting' || d.status === 'blocked')
        job.set('status', job.claimed ? 'in-progress' : 'open').set('waiting_on', 'none').set('next', `Act on the answer: ${text}`);
      return { job, files: [job.save()], message: message('answered', { id, area: d.area, space: space.name, executor: exec, session: 'none', for: job.claimed ? d.claimed_by : null, relayedFor: relayed ? space.owner : null }, text) };
    },
  });
  const d = result.job.data;
  const reserved = result.job.claimed && d.claim_session === 'handoff';
  out.set('id', id).set('pushed', pushed).set('status', d.status).set('reserved_for', reserved ? d.claimed_by : null);
  out.line(`Answered ${space.name}/${id}. Status: ${d.status}${result.job.claimed ? `, ${reserved ? 'reserved for' : 'held by'} ${d.claimed_by}` : ''}.`);
  // A relay does not start other executors: it runs as its own user, and starting agents stays the owner's.
  if (relayed) out.set('relayed_from', relayed);
  if (reserved && !relayed && !args.flags['no-start']) return startExecutor(ctx, space, id, d.claimed_by, { mode: args.flags.headless ? 'headless' : 'interactive', noRex: !!args.flags['no-rex'],
    why: `${exec} answered your question: "${text}". Act on it and carry on with the job.` });
  if (relayed && reserved && d.claimed_by === exec) return out.next(`solos start ${id}   (pick your job up again)`);
  out.next(reserved ? `solos job work ${id} to start ${d.claimed_by} on it` : result.job.claimed ? `${d.claimed_by} picks it up with solos resume ${id}` : `solos job work ${id} or solos start ${id} to work on it`);
}
