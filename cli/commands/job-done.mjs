// solos job done <id> "<outcome>": finish a job, or submit it for review when review is set.
// When the job has a check, run it first and save the output on the job (spec: "Proof").
import { listJobs, assertTransition, OPEN_STATUSES } from '../lib/jobs.mjs';
import { refuse, usage } from '../lib/errors.mjs';
import { removeClaim } from '../lib/claims.mjs';
import { changeJob, assertHolderOrOwner, assertNotAwaitingAnswer, hasCheckpointSinceClaim } from '../lib/lifecycle.mjs';
import { assertCommitted } from '../lib/session.mjs';
import { normalizeId } from '../lib/jobs.mjs';
import { supervisor } from '../lib/route.mjs';
import { CHECK_ENV, runJobCheck, proofText, writeProof } from '../lib/proof.mjs';

export const meta = {
  name: 'job done', summary: 'Finishes a job (or submits it for review). Runs its check, when it has one.',
  usage: 'solos job done <id> "<outcome>"',
};

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  // The check runs inside this command. A check that calls job done would run itself again.
  if (process.env[CHECK_ENV] === '1') refuse('A check cannot finish a job.', 'The check should test the work. job done runs it, and saves what it prints.');
  const outcome = args._.slice(1).join(' ').trim();
  if (!args._[0] || !outcome) usage('Say what came of the job.', meta.usage);
  const owner = space.isOwner(exec);
  if (!owner) assertCommitted(space, normalizeId(space, args._[0]));
  let proof = null;
  const { job, event, pushed } = await changeJob(ctx, args._[0], {
    apply: job => {
      const d = job.data;
      assertHolderOrOwner(space, job, exec, 'finish it');
      assertNotAwaitingAnswer(space, job, exec, 'finish it');
      if (d.status === 'review') refuse(`${d.id} is already waiting for review.`, `${space.owner} runs solos job approve ${d.id} or solos job return ${d.id} "<fix>".`);
      if (!owner && !hasCheckpointSinceClaim(space, job))
        refuse(`You have no checkpoint on ${d.id} since you claimed it.`, `solos checkpoint ${d.id} "<what was done>", then run job done again.`);
      const children = listJobs(space).filter(c => c.data.parent === d.id && OPEN_STATUSES.includes(c.data.status));
      if (children.length) refuse(`${d.id} has open child jobs: ${children.map(c => `${c.id} (${c.data.status})`).join(', ')}.`, 'Finish or drop them first.');
      const command = d.check && d.check !== 'none' ? d.check : null;
      if (command) {
        proof = runJobCheck(space.root, command);
        job.body = writeProof(job.body, proofText(proof));
      } else proof = null;
      // The owner reviewing their own work is pointless, so review applies to other executors only.
      const to = d.review !== 'none' && !owner ? 'review' : 'done';
      assertTransition(d.status, to);
      job.set('status', to).append(exec, 'done', outcome).touch();
      // A gate (owner or ship) is the owner's to approve, never the orchestrator's.
      if (to === 'review') { const who = ['owner', 'ship'].includes(d.gate) ? space.owner : supervisor(space, job); job.set('review', who); return { files: [job.save()], event: 'review', text: outcome, for: who }; }
      job.release();
      return { files: job.relocate(), event: 'done', text: outcome };
    },
  });
  const d = job.data;
  if (event === 'done') removeClaim(space.name, d.id);
  out.set('id', d.id).set('status', d.status).set('path', job.rel).set('pushed', pushed)
    .set('check', proof ? { command: proof.command, exit: proof.exit, timed_out: proof.timedOut } : null);
  if (proof) out.line(`Check: ${proof.command} (${proof.timedOut ? 'timed out' : `exit ${proof.exit}`})`);
  if (event === 'review') {
    out.line(`Submitted ${space.name}/${d.id} for review by ${d.review}. You still hold it.`);
    out.next(`stop here: ${d.review} approves it, or returns it and solos starts you again with what to fix`);
  } else {
    out.line(`Done: ${space.name}/${d.id}: ${d.title}`).line(`File: ${job.rel}`);
    out.next('solos jobs --open');
  }
}
