// solos start <id>: claim a job. The claim counts only once its commit is pushed; git is the lock.
// Also accepts a job handed off to this executor (claim_session "handoff") and gives it a real session.
import { claimJob, printClaim, refuseHeld } from '../lib/session.mjs';

export { refuseHeld };
export const meta = { name: 'start', summary: 'Claims a job and starts work on it.', usage: 'solos start <id>' };

export async function run(ctx) {
  const space = ctx.space;
  const claim = await claimJob(space, ctx.executor, ctx.args._[0]);
  printClaim(ctx.out, space, claim);
  // start is the agent's command; the owner usually means solos job work. Say plainly what just happened.
  if (space.isOwner(ctx.executor)) {
    const id = claim.job.id;
    ctx.out.set('owner_claim', true);
    ctx.out.line(`Note: you now hold ${id} yourself. To have an agent do it instead: solos end ${id} (after a checkpoint) or solos job drop ${id}, then solos job work ${id}.`);
  }
}
