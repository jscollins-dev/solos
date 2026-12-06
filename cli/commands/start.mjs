// solos start <id>: claim a job. The claim counts only once its commit is pushed; git is the lock.
// Also accepts a job handed off to this executor (claim_session "handoff") and gives it a real session.
import { claimJob, printClaim, refuseHeld } from '../lib/session.mjs';

export { refuseHeld };
export const meta = { name: 'start', summary: 'Claims a job and starts work on it.', usage: 'solos start <id>' };

export async function run(ctx) {
  const space = ctx.space;
  printClaim(ctx.out, space, await claimJob(space, ctx.executor, ctx.args._[0]));
}
