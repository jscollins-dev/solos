// solos resume [<id>]: pick a held (or reserved) job back up. Shows where it stands; repairs the local claim record;
// a waiting or blocked job that has been answered goes back to in-progress.
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob } from '../lib/jobs.mjs';
import { git } from '../lib/git.mjs';
import { refuse, SolosError } from '../lib/errors.mjs';
import { historyLines } from '../lib/route.mjs';
import { idAndText, refresh, refuseHeld, linesSince, sinceClaim, readClaim, writeClaim, claimJob } from '../lib/session.mjs';

export const meta = { name: 'resume', summary: 'Shows a job you hold and picks it back up.', usage: 'solos resume [<id>]' };

const WAITING = ['waiting', 'blocked'];
class Skip extends Error {}

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  refresh(space);
  const { id } = idAndText(space, exec, args._);
  let job = findJob(space, id); let d = job.data;
  if (!job.claimed) refuse(`Nobody holds ${id}.`, `solos start ${id} to claim it.`);
  if (d.claimed_by !== exec) refuseHeld(job);
  // Reserved for you (after your own ask, a return, or a handoff): take it up with a fresh session, as start does.
  if (d.claim_session === 'handoff') { await claimJob(space, exec, id); job = findJob(space, id); d = job.data; }

  const rec = readClaim(space.name, id);
  if (!rec || rec.session !== d.claim_session)
    writeClaim(space.name, { id, space: space.name, executor: exec, session: d.claim_session, claimed_at: d.claimed_at });

  let resumed = false; let warning = null;
  if (WAITING.includes(d.status) && linesSince(space, job, v => WAITING.includes(v.status)).some(l => historyLines(l, 'answer').length > 0)) {
    try {
      const r = await transact(space, {
        needsPush: true,
        attempt: () => {
          const j = findJob(space, id); const jd = j.data;
          if (jd.claimed_by !== exec) refuseHeld(j);
          if (!WAITING.includes(jd.status)) throw new Skip(); // someone else already moved it on
          j.set('status', 'in-progress').set('waiting_on', 'none').touch();
          return { job: j, files: [j.save()], message: message('edited', { id, area: jd.area, space: space.name, executor: exec, session: jd.claim_session }, 'back to in-progress after an answer') };
        },
      });
      job = r.result.job; resumed = true;
    } catch (e) {
      if (e instanceof Skip) job = findJob(space, id);
      else if (!(e instanceof SolosError) || e.code !== 4) throw e;
      else warning = `Answered, but still ${d.status}: ${e.message} Run solos resume ${id} again when online.`;
    }
    d = job.data;
  }

  const since = sinceClaim(space, job).filter(l => / \((answer|note)\): /.test(l));
  // Work commits only: solos' own commits (Via: solos) touch just job bookkeeping, and --since has one-second grain.
  const log = git(space.root, ['log', `--since=${d.claimed_at}`, `--grep=^Job: ${id}$`, '--name-only', '--format=@@%(trailers:key=Via,valueonly,separator=)'], { allowFail: true }) || '';
  const files = [...new Set(log.split('@@').flatMap(c => {
    const [via, ...names] = c.split('\n');
    return via.trim() === 'solos' ? [] : names.filter(f => f && f !== job.rel);
  }))].sort();
  const last = job.lastCheckpoint();

  out.set('id', id).set('status', d.status).set('next_action', d.next).set('last_checkpoint', last)
    .set('since_claim', since).set('files', files).set('resumed', resumed).set('job', d);
  out.line(`${space.name}/${id}: ${d.title}`);
  out.line(`Status: ${d.status}${d.waiting_on !== 'none' ? ` (waiting on ${d.waiting_on})` : ''}${resumed ? ' (back from waiting: answered)' : ''}`);
  if (warning) out.line(warning);
  if (d.next !== 'none') out.line(`Next action: ${d.next}`);
  if (last) out.line(`Last entry: ${last}`);
  if (since.length) out.line(['Answers and notes since your claim:', ...since.map(l => '  ' + l)].join('\n'));
  if (files.length) out.line(['Files changed for this job since your claim:', ...files.map(f => '  ' + f)].join('\n'));
  out.next(`solos context ${id}   (read the job, its rules and its area)`, `solos checkpoint ${id} "<what happened>" after each step`, `solos end ${id} when you stop`);
}
