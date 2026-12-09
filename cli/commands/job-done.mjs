// solos job done <id> "<outcome>": finish a job, or submit it for review when review is set.
// When the job has a check, run it first and save the output on the job (spec: "Proof"). A failing check stops an
// executor's job done (the gate): twice back to the holder to fix, the third time to the supervisor. The owner is not stopped.
import fs from 'node:fs';
import { pipelineRel, isPipelineName, unfinishedPipeline } from '../lib/pipeline.mjs';
import { listJobs, assertTransition, OPEN_STATUSES } from '../lib/jobs.mjs';
import { refuse, usage, SolosError } from '../lib/errors.mjs';
import { removeClaim } from '../lib/claims.mjs';
import { changeJob, assertHolderOrOwner, assertNotAwaitingAnswer, hasCheckpointSinceClaim } from '../lib/lifecycle.mjs';
import { assertCommitted } from '../lib/session.mjs';
import { normalizeId } from '../lib/jobs.mjs';
import { supervisor } from '../lib/route.mjs';
import { CHECK_ENV, GATE_ROUNDS, gateFailed, gateFailures, runJobCheck, proofText, writeProof } from '../lib/proof.mjs';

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
  let proof = null; let gate = null;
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
      const file = isPipelineName(d.pipeline) ? space.file(pipelineRel(d.area, d.pipeline)) : null;
      const unplanned = unfinishedPipeline(d, file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null,
        new Set(listJobs(space).filter(c => c.data.parent === d.id).map(c => c.data.step)));
      if (unplanned) refuse(`${d.id} ${unplanned}.`, `Run solos job plan ${d.id}, then finish the jobs it makes. Only ${space.owner} can take the pipeline off: solos job edit ${d.id} --pipeline none.`);
      const command = d.check && d.check !== 'none' ? d.check : null;
      proof = null; gate = null; // apply may run again after a pull
      if (command) {
        proof = runJobCheck(space.root, command);
        job.body = writeProof(job.body, proofText(proof));
        if (gateFailed(proof) && !owner) {
          const to = supervisor(space, job);
          const round = gateFailures(job.body, { isOwner: n => space.isOwner(n), isRelay: n => space.isRelay(n), supervisor: to }) + 1;
          const what = proof.timedOut ? 'timed out' : `exit ${proof.exit}`;
          gate = { round, to, escalated: round >= GATE_ROUNDS };
          if (!gate.escalated) {
            job.append(exec, 'gate', `check failed (${what}), failure ${round} of ${GATE_ROUNDS}`).touch();
            return { files: [job.save()], event: 'gate-failed', text: `${what}, failure ${round} of ${GATE_ROUNDS}` };
          }
          // A blocked job (waiting on a thing) escalates too: the supervisor's decision replaces what it waited on.
          if (!['waiting', 'blocked'].includes(d.status)) assertTransition(d.status, 'waiting');
          job.append(exec, 'gate', `escalated: check failed (${what}) ${GATE_ROUNDS} times, ${to} decides`)
            .set('status', 'waiting').set('waiting_on', to).set('next', `Check failed ${GATE_ROUNDS} times: ${command}`)
            .claim(exec, 'handoff', d.claimed_at).touch(); // reserved for the holder, as ask does, so an answer starts them again
          return { files: [job.save()], event: 'escalated', text: `check failed ${GATE_ROUNDS} times (${what})`, for: to };
        }
      }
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
  if (gate) {
    const fail = { id: d.id, status: d.status, pushed, path: job.rel, round: gate.round, escalated: gate.escalated, waiting_on: gate.escalated ? gate.to : null,
      check: { command: proof.command, exit: proof.exit, timed_out: proof.timedOut } };
    const failed = `The check on ${d.id} failed (${proof.timedOut ? 'timed out' : `exit ${proof.exit}`}): ${proof.command}. The output is under ## Proof in ${job.rel}.`;
    if (!gate.escalated) throw new SolosError(failed, { code: 1, data: fail,
      fix: `Fix the work, commit it, then run solos job done ${d.id} "<outcome>" again. Failure ${gate.round} of ${GATE_ROUNDS}: after ${GATE_ROUNDS}, the job goes to ${gate.to}.` });
    removeClaim(space.name, d.id);
    throw new SolosError(`${failed} That was failure ${GATE_ROUNDS} of ${GATE_ROUNDS}; ${d.id} is waiting on ${gate.to}.`, { code: 1, data: fail,
      fix: `Stop here: do not wait or poll. When ${gate.to} answers, solos starts you again on this job and the answer is in solos context.` });
  }
  if (event === 'done') removeClaim(space.name, d.id);
  out.set('id', d.id).set('status', d.status).set('path', job.rel).set('pushed', pushed)
    .set('check', proof ? { command: proof.command, exit: proof.exit, timed_out: proof.timedOut } : null);
  if (proof) out.line(`Check: ${proof.command} (${proof.timedOut ? 'timed out' : `exit ${proof.exit}`})`);
  if (proof && gateFailed(proof)) out.line(`The check failed. ${space.owner} is not stopped by it, so the job went on; the failed proof is saved.`);
  if (event === 'review') {
    out.line(`Submitted ${space.name}/${d.id} for review by ${d.review}. You still hold it.`);
    out.next(`stop here: ${d.review} approves it, or returns it and solos starts you again with what to fix`);
  } else {
    out.line(`Done: ${space.name}/${d.id}: ${d.title}`).line(`File: ${job.rel}`);
    out.next('solos jobs --open');
  }
}
