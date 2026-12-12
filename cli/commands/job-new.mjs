// solos job new <space>/<area> "<title>" (or --area <area> inside a space): allocate the next id and create the job.
import fs from 'node:fs';
import path from 'node:path';
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { nextIdNumber, jobDir, slugify, newJobText, findJob } from '../lib/jobs.mjs';
import { today, nowIso } from '../lib/config.mjs';
import { usage, refuse } from '../lib/errors.mjs';
import { newSession, writeClaim } from '../lib/claims.mjs';
import { assertModelChoice } from '../lib/models.mjs';
import { editText } from '../lib/editor.mjs';
import { resolveDeps, depValue, resolveReviewOf } from '../lib/deps.mjs';
import { checkFlag } from '../lib/proof.mjs';

export const meta = {
  name: 'job new', summary: 'Creates a job with the next id. --start also claims it.',
  usage: 'solos job new <space>/<area> "<title>" [--area <area>] [--project p] [--client c] [--parent id] [--depends-on id,id] [--review-of id] [--priority 1-3] [--review] [--goal g, or --goal alone for your editor] [--never n, or --never alone for your editor] [--model m [--expensive]] [--next "..."] [--check "<command>" | --no-check] [--start]',
  booleans: ['start', 'review', 'expensive', 'no-check'],
};

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const f = { ...args.flags };
  let words = args._;
  const scope = (words[0] || '').match(/^([a-z][a-z0-9-]*)\/([a-z][a-z0-9-]*)$/);
  if (scope && scope[1] === space.name) { if (f.area && f.area !== scope[2]) usage(`Two areas given: ${scope[2]} and ${f.area}.`, meta.usage); f.area = scope[2]; words = words.slice(1); }
  const title = words.join(' ').trim();
  if (!title) usage('A job needs a title.', meta.usage);
  if (!f.area) usage('A job needs an area.', `solos job new ${space.name}/<area> "<title>", with an area of: ${space.areas.join(', ')}`);
  space.assertArea(f.area);
  const goal = f.goal === true ? editText('', 'goal') : typeof f.goal === 'string' ? f.goal.trim() : '';
  const never = f.never === true ? editText('', 'never') : typeof f.never === 'string' ? f.never.trim() : '';
  if ('never' in f && !never) usage('--never needs text.', 'solos job new ... --never "<what the work must not do>"');
  const check = checkFlag(f.check);
  if (f['no-check'] && check !== 'none') usage('--check and --no-check contradict each other.', 'Give a check command, or --no-check to go without one.');
  if (space.requiresCheck && check === 'none' && !f['no-check'])
    usage(`${space.name} requires every job to have a check, and this one has none.`,
      'Add --check "<command>": one shell command that passes only when the work is done. If nothing can test this job, say so with --no-check.');
  const model = typeof f.model === 'string' ? f.model : 'none';
  assertModelChoice(space, exec, model, f);
  const priority = String(f.priority || 2);
  if (!['1', '2', '3'].includes(priority)) usage('Priority is 1, 2 or 3.');
  if (f.start) space.assertCanClaim(exec, f.area);
  let parent = 'none';
  if (f.parent) parent = findJob(space, f.parent).id;
  // Jobs are never deleted, so ids checked here still exist when the job is written.
  const deps = 'depends-on' in f ? resolveDeps(space, f['depends-on']) : [];
  const reviewOf = 'review-of' in f ? resolveReviewOf(space, f['review-of']) : 'none';
  const session = f.start ? newSession() : 'none';
  const at = nowIso();

  const { pushed, result } = await transact(space, {
    needsPush: true,
    attempt: () => {
      const n = nextIdNumber(space);
      const id = `${space.prefix}${n}`;
      const dir = jobDir(space, { area: f.area, project: f.project, client: f.client });
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${id}-${slugify(title)}.md`);
      if (fs.existsSync(file)) refuse(`${path.relative(space.root, file)} already exists.`, 'Run `solos check`.', 5);
      const fields = {
        id, title, status: f.start ? 'in-progress' : 'open', area: f.area, pipeline: f.pipeline || 'none',
        project: f.project || 'none', client: f.client || 'none', parent, depends_on: depValue(deps), review_of: reviewOf, priority, review: f.review ? space.owner : 'none', model,
        updated: today(), next: f.next || 'none', check, waiting_on: 'none',
        claimed_by: f.start ? exec : 'none', claimed_at: f.start ? at : 'none', claim_session: session,
      };
      const text = newJobText(fields, title, never);
      fs.writeFileSync(file, goal ? text.replace('\n## Goal\n\n', `\n## Goal\n\n${goal}\n\n`) : text);
      const idFile = space.file('.solos', 'next-id');
      fs.mkdirSync(path.dirname(idFile), { recursive: true });
      fs.writeFileSync(idFile, `${n + 1}\n`);
      return { id, file, files: [file, idFile], message: message('created', { id, area: f.area, space: space.name, executor: exec, session }, title) };
    },
  });
  const { id, file } = result;
  if (f.start) writeClaim(space.name, { id, space: space.name, executor: exec, session, claimed_at: at });
  out.set('id', id).set('path', path.relative(space.root, file)).set('claimed', !!f.start).set('pushed', pushed);
  out.line(`Created ${space.name}/${id}: ${title}${f.start ? ' (claimed by you)' : ''}`);
  out.line(`File: ${path.relative(space.root, file)}`);
  if (f.start) out.next(`solos context ${id}`, `solos checkpoint ${id} "<what happened>"`);
  else if (space.isOwner(exec)) out.next(...(goal ? [] : [`solos job edit ${id} --goal   (write the brief)`]), `solos job work ${id}   (start an agent on it)`);
  else out.next(`solos start ${id}`);
}
