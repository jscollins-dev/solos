// Who acts next on a job. A child job reports to whoever holds its parent (an orchestrator) when that is not
// the owner, so workers' questions and reviews go to the orchestrator first; everything else goes to the owner.
// The owner may always decide too. Owner and ship gates are not routed here: they stay the owner's.
import { findJob } from './jobs.mjs';
import { refuse } from './errors.mjs';

export function supervisor(space, job) {
  const p = job.data.parent;
  if (p && p !== 'none') {
    let parent = null;
    try { parent = findJob(space, p); } catch {}
    const h = parent?.claimed ? parent.data.claimed_by : null;
    if (h && !space.isOwner(h) && h !== job.data.claimed_by) return h;
  }
  return space.owner;
}

// Whether a job routed to `who` is for `exec`: the same executor, or the owner (by name or as any owner executor).
export const isFor = (space, who, exec) => !!who && (who === exec || (space.isOwner(exec) && (who === space.owner || space.isOwner(who))));

// The owner, or the executor this decision was routed to.
export function assertDecider(space, exec, who, what) {
  if (space.isOwner(exec) || who === exec) return;
  refuse(`Only ${space.owner}${who && who !== space.owner && who !== 'none' ? ` or ${who}` : ''} can ${what}.`, `Leave a note instead: solos note <id> "<text>".`);
}
