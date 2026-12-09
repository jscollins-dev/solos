// Shared by the job lifecycle and reading commands: who may change a job, body sections,
// moving job files, the change-and-push wrapper, and reading solos events from git history.
import { waitsOnPerson } from './route.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { transact } from './txn.mjs';
import { message, parseTrailers } from './events.mjs';
import { findJob } from './jobs.mjs';
import { git } from './git.mjs';
import { refuse } from './errors.mjs';

export function assertHolderOrOwner(space, job, exec, what) {
  if (space.isOwner(exec) || job.heldBy(exec)) return;
  const d = job.data;
  if (job.claimed) refuse(`${d.id} is held by ${d.claimed_by}; only the holder or ${space.owner} can ${what}.`, `Leave a note instead: solos note ${d.id} "..."`);
  refuse(`${d.id} is not claimed; only ${space.owner} can ${what}.`, `Claim it first (solos start ${d.id}) if it is open, or ask ${space.owner}.`);
}

// A job waiting on someone else's answer moves on only through that answer (job answer, or resume after it).
export function assertNotAwaitingAnswer(space, job, exec, what) {
  const d = job.data;
  if (space.isOwner(exec) || !waitsOnPerson(space, d) || d.waiting_on === exec) return;
  refuse(`${d.id} is ${d.status} on ${d.waiting_on}; only their answer moves it on, so you cannot ${what} now.`,
    `Wait for the answer; meanwhile solos checkpoint or solos note, or solos end ${d.id} to stop.`);
}

// Text of a `## <name>` section, up to the next `## ` heading.
export function getSection(body, name) {
  const m = body.match(new RegExp(`^## ${name}[ \\t]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'));
  return m ? m[1].trim() : null;
}

export function setSection(body, name, text) {
  const re = new RegExp(`^## ${name}[ \\t]*\\n[\\s\\S]*?(?=^## |(?![\\s\\S]))`, 'm');
  const block = `## ${name}\n\n${text.trim()}\n\n`;
  if (re.test(body)) return body.replace(re, block);
  const i = body.search(/^## /m);
  return i < 0 ? body.replace(/\s*$/, '\n\n') + block : body.slice(0, i) + block + body.slice(i);
}

// The `## Never` section sits right after `## Done means`, or before Proof and Checkpoints when there is none.
export function setNever(body, text) {
  if (getSection(body, 'Never') !== null) return setSection(body, 'Never', text);
  const block = `## Never\n\n${text.trim()}\n\n`;
  const done = body.match(/^## Done means[ \t]*\n[\s\S]*?(?=^## |(?![\s\S]))/m);
  if (done) { const at = done.index + done[0].length; return body.slice(0, at).replace(/\s*$/, '\n\n') + block + body.slice(at); }
  return setSection(body, 'Never', text);
}

// Moves a job file into another jobs folder, keeping a done/ or dropped/ subfolder. Returns the paths touched.
export function moveJob(job, newBase) {
  const dir = path.dirname(job.path);
  const sub = ['done', 'dropped'].includes(path.basename(dir)) ? path.basename(dir) : '';
  const target = sub ? path.join(newBase, sub) : newBase;
  if (target === dir) return [job.save()];
  fs.mkdirSync(target, { recursive: true });
  const old = job.path;
  job.path = path.join(target, path.basename(old));
  fs.rmSync(old);
  job.save();
  return [old, job.path];
}

// Runs one change to one job through transact(). apply(job) checks preconditions, changes the job
// and returns { files, event, text, for } (for: who acts next, if anyone). The Session trailer is the claim session when the holder acts.
export async function changeJob(ctx, idArg, { needsPush = true, apply }) {
  const space = ctx.space; const exec = ctx.executor;
  const { pushed, result } = await transact(space, {
    needsPush,
    attempt: () => {
      const job = findJob(space, idArg);
      const session = job.heldBy(exec) ? job.data.claim_session : 'none';
      const { files, event, text, for: forWho } = apply(job);
      return { job, event, files, message: message(event, { id: job.id, area: job.data.area, space: space.name, executor: exec, session, for: forWho }, text) };
    },
  });
  return { job: result.job, event: result.event, pushed };
}

// Commits that carry `Via: solos`, newest first: { hash, date (ISO), subject, job, event, area, executor, session }.
export function readEvents(space) {
  const raw = git(space.root, ['log', '--format=%H%x1f%cI%x1f%s%x1f%B%x1e'], { allowFail: true }) || '';
  return raw.split('\x1e').map(r => r.trim()).filter(Boolean).map(r => {
    const [hash, date, subject, body] = r.split('\x1f');
    return { hash, date, subject, ...parseTrailers(body || '') };
  }).filter(e => e.via === 'solos');
}

// True when the holder has a checkpoint commit for this job at or after the claim time.
export function hasCheckpointSinceClaim(space, job) {
  const since = Date.parse(job.data.claimed_at);
  return readEvents(space).some(e => e.event === 'checkpoint' && e.job === job.id &&
    e.executor === job.data.claimed_by && Date.parse(e.date) >= since);
}
