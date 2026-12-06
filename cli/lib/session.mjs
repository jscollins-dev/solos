// Shared pieces of the session commands: claiming, finding "my" job, holder checks, and job history.
import { transact } from './txn.mjs';
import { message } from './events.mjs';
import { findJob, normalizeId } from './jobs.mjs';
import { assertReady, assertOtherWorker } from './deps.mjs';
import { nowIso } from './config.mjs';
import { git } from './git.mjs';
import { parse, escapeRe } from './frontmatter.mjs';
import { refuse, SolosError } from './errors.mjs';
import { newSession, writeClaim, readClaim, listClaims, removeClaim } from './claims.mjs';

export function refuseHeld(job) {
  const d = job.data;
  const last = job.lastCheckpoint();
  throw new SolosError(`${d.id} is claimed by ${d.claimed_by} (session ${d.claim_session}) since ${d.claimed_at}.` +
    (last ? `\nLast checkpoint: ${last}` : ''), {
    fix: `pick another job (solos jobs --open), leave the holder a note (solos note ${d.id} "..."), or the owner can move it (solos job take ${d.id} "<why>").`,
  });
}

// Claims a job for exec, as `start` and `next` do. A job reserved for exec by a handoff (claim_session "handoff")
// is accepted (an open one, reserved by solos job work, becomes in-progress); otherwise the job must be open and unclaimed.
export async function claimJob(space, exec, idArg) {
  const session = newSession(); const at = nowIso();
  let result = {};
  const { pushed } = await transact(space, {
    needsPush: true,
    attempt: () => {
      const job = findJob(space, idArg);
      const d = job.data;
      result = { job };
      const handoff = d.claimed_by === exec && d.claim_session === 'handoff';
      result.from = handoff ? 'reservation' : 'new';
      if (job.claimed && !handoff) {
        if (d.claimed_by === exec) refuse(`You already hold ${d.id}.`, `solos resume ${d.id}`);
        refuseHeld(job);
      }
      if (!handoff && d.status !== 'open')
        refuse(`${d.id} is ${d.status}, not open.`, d.status === 'done' || d.status === 'dropped' ? `The owner can reopen it: solos job reopen ${d.id} "<why>".` : `solos resume ${d.id} if it is yours, or solos who to see who holds it.`);
      space.assertCanClaim(exec, d.area);
      assertOtherWorker(space, job, exec);
      // Starting work waits for the dependencies; taking up a job already under way (after an ask) does not.
      if (d.status === 'open') { assertReady(space, job); job.set('status', 'in-progress'); }
      // Taking up your own reservation (after an ask) keeps the original claim time, so 'since the claim' still covers the answer.
      job.claim(exec, session, handoff && d.claimed_at !== 'none' && d.claimed_by === exec ? d.claimed_at : at).touch();
      return { job, files: [job.save()], message: message('claimed', { id: d.id, area: d.area, space: space.name, executor: exec, session }) };
    },
  });
  const job = result.job;
  writeClaim(space.name, { id: job.id, space: space.name, executor: exec, session, claimed_at: job.data.claimed_at });
  return { job, session, pushed, from: result.from };
}

export function printClaim(out, space, { job, session, pushed, from }) {
  const d = job.data;
  out.set('id', d.id).set('session', session).set('path', job.rel).set('pushed', pushed).set('job', d);
  if (from) out.set('claim', from);
  const how = from === 'reservation' ? 'Took up the reservation; you now hold' : from === 'new' ? 'Claimed; you now hold' : 'You hold';
  out.line(`${how} ${space.name}/${d.id}: ${d.title}`);
  out.line(`Area: ${d.area}   Priority: ${d.priority}   Status: ${d.status}   File: ${job.rel}`);
  if (d.next !== 'none') out.line(`Next action: ${d.next}`);
  out.next(`solos context ${d.id}   (read the job, its rules and its area before working)`,
    `solos checkpoint ${d.id} "<what happened>" after each step`,
    `solos ask ${d.id} "<question>" if you need the owner; solos end ${d.id} when you stop`);
}

// Best-effort update of the checkout before reading it. Offline, the local state is used as it is.
export function refresh(space) {
  if (git(space.root, ['pull', '--quiet', '--rebase', '--autostash'], { allowFail: true }) === null) {
    git(space.root, ['rebase', '--abort'], { allowFail: true });
    space.offline = true;
  }
}

const looksLikeId = (space, s) => new RegExp(`^([\\w-]+/)?(${space.prefix})?\\d+$`).test(s);

// Splits positionals into a job id and the rest. The id may be left out ("[<id>]"): then it is this
// executor's only local claim in the space. With text expected, a lone positional is the text.
export function idAndText(space, exec, positionals, { text = false } = {}) {
  const p = [...positionals];
  const given = text ? (p.length >= 2 && looksLikeId(space, p[0])) : p.length >= 1;
  const id = given ? normalizeId(space, p.shift()) : myOnlyClaim(space, exec);
  return { id, text: p.join(' ').trim() };
}

function myOnlyClaim(space, exec) {
  const mine = [];
  for (const rec of listClaims(space.name)) {
    if (rec.executor !== exec) continue;
    let job = null;
    try { job = findJob(space, rec.id); } catch {}
    if (job && job.data.claimed_by === exec) mine.push(rec.id);
    else removeClaim(space.name, rec.id); // stale: the job file no longer says we hold it
  }
  if (!mine.length) refuse(`You hold no job in ${space.name} on this machine.`, 'Pass a job id, or run `solos next` to pick one up.', 2);
  if (mine.length > 1) refuse(`You hold several jobs in ${space.name}: ${mine.sort().join(', ')}.`, `Pass one of them: ${mine.join(', ')}.`, 2);
  return mine[0];
}

export function assertHolder(job, exec) {
  const d = job.data;
  if (d.claimed_by === exec && d.claim_session === 'handoff') refuse(`${d.id} is reserved for you but not started.`, `\`solos start ${d.id}\` (or \`solos resume ${d.id}\`) first.`);
  if (d.claimed_by === exec) return;
  if (job.claimed) refuse(`${d.id} is held by ${d.claimed_by}, not you.`, '`solos who` shows who holds what; leave the holder a note with `solos note`.');
  refuse(`Nobody holds ${d.id}.`, `\`solos start ${d.id}\` to claim it, or \`solos who\` to see who holds what.`);
}

export const logLines = body => body.split('\n').filter(l => /^- \d{4}-\d\d-\d\d \d\d:\d\d /.test(l));

// Committed versions of a job file, newest first, as { data, body }.
function* versions(space, job) {
  const out = git(space.root, ['log', '--follow', '--name-only', '--format=@@%H', '--', job.rel], { allowFail: true }) || '';
  for (const chunk of out.split('@@').filter(Boolean)) {
    const [hash, ...rest] = chunk.split('\n').filter(Boolean);
    const text = git(space.root, ['show', `${hash}:${rest[rest.length - 1]}`], { allowFail: true });
    if (text === null) return;
    yield parse(text);
  }
}

// The log lines appended since the job last entered a state where pred(data) holds without a break
// (for example since the current claim was made). Bodies only grow at the end, so a count is enough.
export function linesSince(space, job, pred) {
  let base = null;
  for (const v of versions(space, job)) {
    if (!pred(v.data)) break;
    base = v;
  }
  const now = logLines(job.body);
  return base ? now.slice(logLines(base.body).length) : now;
}

export const sinceClaim = (space, job) => linesSince(space, job, d => d.claimed_at === job.data.claimed_at && d.claimed_by === job.data.claimed_by);

export { escapeRe };

export { readClaim, writeClaim, removeClaim };

// Work left uncommitted in the checkout would be lost to the next session, so finishing or ending refuses it.
export function assertCommitted(space, id) {
  const st = git(space.root, ['status', '--porcelain', '--untracked-files=all'], { allowFail: true });
  if (!st) return;
  const files = st.split('\n').map(l => l.slice(3)).filter(Boolean);
  refuse(`Uncommitted work in ${space.name}: ${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}.`,
    `Commit what belongs to the job, ending the message with a "Job: ${id}" trailer, and remove anything that should not be kept. Then run this again.`);
}
