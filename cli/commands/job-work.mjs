// solos job work <id> [--by <executor>] [--headless] [--no-rex]: the owner starts an agent on a job.
// Reserves the job for the executor (as a handoff does), then starts the executor from its launch entry in
// executors.json with one prompt, in a Rex tab on the executor's machine, as its own user, in its own checkout.
// The agent's `solos start` turns the reservation into its claim. Without Rex, prints the command to run.
// An executor with no launch entry works unwatched, so its jobs get review (the owner approves) unless --no-review.
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob, listJobs, OPEN_STATUSES } from '../lib/jobs.mjs';
import { nowIso } from '../lib/config.mjs';
import { checkFreeze } from '../lib/freeze.mjs';
import { refuse, usage } from '../lib/errors.mjs';
import { refresh } from '../lib/session.mjs';
import { startExecutor, hasLaunch } from '../lib/launch.mjs';
import { assertModelChoice, launchModel } from '../lib/models.mjs';
import { changeJob } from '../lib/lifecycle.mjs';
import { assertReady, assertOtherWorker } from '../lib/deps.mjs';

export const meta = {
  name: 'job work', booleans: ['headless', 'no-rex', 'expensive', 'no-review'],
  summary: 'Owner: reserves a job for an executor and starts it there, in a Rex tab when Rex is available.',
  usage: 'solos job work <id> [--by <executor>] [--model m [--expensive]] [--headless] [--no-rex] [--no-review]',
};

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const me = ctx.executor;
  const idArg = args._[0];
  if (!idArg) usage('Which job?', meta.usage);
  space.assertOwner(me, 'start agents on jobs');
  refresh(space);

  const first = findJob(space, idArg);
  if (first.data.status === 'open') assertReady(space, first);
  const area = first.data.area;
  const by = typeof args.flags.by === 'string' ? args.flags.by : pickExecutor(space, area);
  const entry = space.executors[by];
  if (!entry) refuse(`${by} is not in ${space.name}'s executors.json.`, 'Pass --by with one of: ' + (Object.keys(space.executors).join(', ') || 'none listed'));
  space.assertCanClaim(by, area);
  assertOtherWorker(space, first, by);
  checkFreeze(by);
  const mode = args.flags.headless ? 'headless' : 'interactive';
  const model = typeof args.flags.model === 'string' ? args.flags.model : null; // kept on the job, so later starts use it too
  if (model) assertModelChoice(space, me, model, args.flags);

  // Check the model before reserving, so a refusal (an expensive model already in use) leaves the job as it was.
  if (entry.model || model) { const view = findJob(space, idArg); if (model) view.data.model = model; launchModel(space, by, entry, view); }

  // Reserve: an open, unclaimed job becomes claimed_by <by> with claim_session "handoff".
  const pre = findJob(space, idArg).data;
  const again = pre.claimed_by === by && pre.claim_session === 'handoff'; // already reserved: just start it again
  const { pushed, result } = again ? { pushed: true, result: { job: findJob(space, idArg) } } : await transact(space, {
    needsPush: true,
    attempt: () => {
      const job = findJob(space, idArg); const d = job.data;
      if (job.claimed) refuse(`${d.id} is held by ${d.claimed_by}.`, d.claimed_by === by ? `It is already working; look for its tab, or it runs solos resume ${d.id}.` : `solos who; the owner can move it with solos job take ${d.id} "<why>".`);
      if (d.status !== 'open') refuse(`${d.id} is ${d.status}, not open.`, `solos job show ${d.id}`);
      assertReady(space, job); // again after the pull
      const max = Number(entry.max_workers ?? 1);
      const busy = listJobs(space).filter(j => j.data.claimed_by === by && OPEN_STATUSES.includes(j.data.status)).length;
      if (busy >= max) refuse(`${by} already has ${busy} job(s), its max_workers is ${max}.`, `solos who; wait for one to end, or raise max_workers in executors.json.`);
      if (model) job.set('model', model);
      const using = model || (d.model && d.model !== 'none' ? d.model : entry.model);
      const text = `for ${by}${using ? ` (${using})` : ''}`;
      if (!hasLaunch(entry) && d.review === 'none' && !args.flags['no-review']) job.set('review', space.owner);
      job.append(me, 'reserved', text).claim(by, 'handoff', nowIso()).touch();
      return { job, files: [job.save()], message: message('reserved', { id: d.id, area: d.area, space: space.name, executor: me, for: by }, text) };
    },
  });
  if (again && model && pre.model !== model)
    await changeJob(ctx, idArg, { apply: j => { j.set('model', model).touch(); return { files: [j.save()], event: 'edited', text: `model ${model}` }; } });
  const job = result.job; const id = job.id;
  out.set('id', id).set('by', by).set('pushed', pushed);
  out.set('review', job.data.review);
  out.line(`${space.name}/${id} is reserved for ${by}.${job.data.review !== 'none' ? ` ${job.data.review} reviews it before it is done.` : ''}`);

  startExecutor(ctx, space, id, by, { mode, noRex: !!args.flags['no-rex'] });
}

// With no --by: the one executor (not the owner) that may claim the area and has a launch entry.
function pickExecutor(space, area) {
  const fit = Object.entries(space.executors).filter(([e, v]) => !space.isOwner(e) && space.canClaim(e, area) && hasLaunch(v)).map(([e]) => e);
  if (fit.length === 1) return fit[0];
  refuse(fit.length ? `More than one executor can take ${area} jobs: ${fit.join(', ')}.` : `No executor with a launch entry can take ${area} jobs.`, 'Pass --by <executor>.', 2);
}
