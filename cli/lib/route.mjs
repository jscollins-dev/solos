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

// Whether a waiting or blocked job waits on a person (the owner or a listed executor) rather than on a thing such
// as "DNS propagation". A job waiting on a person moves on only through that person's answer.
export const waitsOnPerson = (space, d) => !!d && ['waiting', 'blocked'].includes(d.status) && !!d.waiting_on && d.waiting_on !== 'none'
  && (space.isOwner(d.waiting_on) || d.waiting_on === space.owner || !!space.executors[d.waiting_on]);

// History lines: `- YYYY-MM-DD HH:MM <executor> (<kind>): text`. Counted by kind, anchored so text inside a note cannot pass.
export const historyLines = (text, kind) => (text || '').split('\n').map((l, i) => [l, i]).filter(([l]) => new RegExp(`^- \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d \\S+ \\(${kind}\\): `).test(l)).map(([, i]) => i);
// Whether the last question in a job's history has an answer after it.
export const answeredSinceQuestion = text => { const q = historyLines(text, 'question'), a = historyLines(text, 'answer'); return a.length > 0 && (q.length === 0 || a[a.length - 1] > q[q.length - 1]); };

// The owner, or the executor this decision was routed to.
export function assertDecider(space, exec, who, what) {
  if (space.isOwner(exec) || who === exec) return;
  refuse(`Only ${space.owner}${who && who !== space.owner && who !== 'none' ? ` or ${who}` : ''} can ${what}.`, `Leave a note instead: solos note <id> "<text>".`);
}
