// solos job plan <id>: turns the job's pipeline into child jobs, one per step, in one commit. Each child records its
// step, so planning again adds only steps not yet planned from the job's pipeline (one that gained a step, or another
// pipeline the owner gave the job) and never duplicates.
import fs from 'node:fs';
import path from 'node:path';
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob, listJobs, nextIdNumber, jobDir, slugify, newJobText } from '../lib/jobs.mjs';
import { today } from '../lib/config.mjs';
import { refuse, usage, SolosError } from '../lib/errors.mjs';
import { assertHolderOrOwner, getSection } from '../lib/lifecycle.mjs';
import { assertModelChoice } from '../lib/models.mjs';
import { depValue } from '../lib/deps.mjs';
import { git } from '../lib/git.mjs';
import { refresh } from '../lib/session.mjs';
import { pipelineRel, isPipelineName, readPipeline, plannedSteps } from '../lib/pipeline.mjs';

export const meta = {
  name: 'job plan', summary: "Turns a job's pipeline into child jobs, one per step not yet planned.",
  usage: 'solos job plan <id> [--expensive]', booleans: ['expensive'],
};

// The parent, its pipeline and the steps still to plan, read fresh; refuses what cannot be planned.
function prepare(space, exec, idArg, flags) {
  const parent = findJob(space, idArg); const d = parent.data;
  assertHolderOrOwner(space, parent, exec, 'plan it');
  if (['done', 'dropped'].includes(d.status)) refuse(`${d.id} is ${d.status}; finished jobs are not planned.`, `${space.owner} can reopen it first: solos job reopen ${d.id} "<why>".`);
  if (!d.pipeline || d.pipeline === 'none') refuse(`${d.id} has no pipeline.`, `Set one from areas/${d.area}/pipelines/: solos job edit ${d.id} --pipeline <name>.`);
  const rel = pipelineRel(d.area, d.pipeline);
  if (!isPipelineName(d.pipeline) || !fs.existsSync(space.file(rel))) refuse(`No pipeline "${d.pipeline}" in the ${d.area} area (${rel}).`, `A job is planned from a pipeline in its own area; see areas/${d.area}/pipelines/.`);
  // CI checks the new jobs against the committed file (and a gate only binds once it is committed), so plan from nothing else.
  if (git(space.root, ['hash-object', `--path=${rel}`, rel]) !== git(space.root, ['rev-parse', '--verify', '--quiet', `HEAD:${rel}`], { allowFail: true }))
    refuse(`${rel} differs from the last commit.`, `Commit it first (a pipeline file is ${space.owner}'s to change), then plan again.`);
  const p = readPipeline(space, rel);
  if (p.problems.length) throw new SolosError(`${rel} has problems:\n${p.problems.map(x => `  ${x.at}: ${x.problem}`).join('\n')}`, { fix: 'Fix the pipeline file, then plan again (solos check lists the same problems).', data: { problems: p.problems } });
  for (const s of p.steps) if (s.model) assertModelChoice(space, exec, s.model, flags);
  const planned = plannedSteps(d.pipeline, listJobs(space).filter(j => j.data.parent === d.id));
  return { parent, rel, steps: p.steps, planned, todo: p.steps.filter(s => !planned.has(s.id)) };
}

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  if (!args._[0]) usage('Which job?', meta.usage);
  refresh(space);
  const first = prepare(space, exec, args._[0], args.flags);
  if (!first.todo.length) return show(out, space, first, []);

  const { pushed, result } = await transact(space, {
    needsPush: true,
    attempt: () => {
      const plan = prepare(space, exec, args._[0], args.flags); // again after the pull: someone may have planned meanwhile
      const { parent, rel, steps, planned, todo } = plan; const d = parent.data;
      if (!todo.length) refuse(`Every step of ${d.pipeline} already has a job under ${d.id}.`, `solos job show ${d.id}`);
      const n = nextIdNumber(space);
      const ids = new Map([...planned].map(([s, j]) => [s, j.id]));
      todo.forEach((s, i) => ids.set(s.id, `${space.prefix}${n + i}`));
      // Work that a review step looks at goes to review when done, so its reviewers see it before it counts.
      const reviewed = new Set(steps.map(s => s.review_of).filter(Boolean));
      const never = getSection(parent.body, 'Never'); // each new child inherits the parent's Never as written now
      const dir = jobDir(space, d);
      fs.mkdirSync(dir, { recursive: true });
      const files = []; const made = [];
      for (const s of todo) {
        const id = ids.get(s.id);
        const file = path.join(dir, `${id}-${slugify(s.title)}.md`);
        if (fs.existsSync(file)) refuse(`${path.relative(space.root, file)} already exists.`, 'Run `solos check`.', 5);
        const fields = {
          id, title: s.title, status: 'open', area: d.area, pipeline: d.pipeline, project: d.project, client: d.client, parent: d.id,
          depends_on: depValue(s.after.map(a => ids.get(a))), review_of: s.review_of ? ids.get(s.review_of) : 'none', step: s.id, gate: s.gate || 'none',
          priority: d.priority, review: s.gate || reviewed.has(s.id) ? space.owner : 'none', model: s.model || 'none',
          updated: today(), next: 'none', check: s.check || 'none', waiting_on: 'none', claimed_by: 'none', claimed_at: 'none', claim_session: 'none',
        };
        const goal = `Step "${s.id}" of the ${d.pipeline} pipeline (${rel}), for ${d.id}: ${d.title}.` +
          (s.gate ? ` A ${s.gate} gate: ${space.owner} approves it before it counts as done.` : '');
        fs.writeFileSync(file, newJobText(fields, s.title, never || '').replace('\n## Goal\n\n', `\n## Goal\n\n${goal}\n\n`));
        files.push(file); made.push({ id, step: s.id, title: s.title, depends_on: s.after.map(a => ids.get(a)), review_of: fields.review_of, gate: fields.gate, path: path.relative(space.root, file) });
      }
      const idFile = space.file('.solos', 'next-id');
      fs.mkdirSync(path.dirname(idFile), { recursive: true });
      fs.writeFileSync(idFile, `${n + todo.length}\n`);
      const text = `${made.length} job${made.length === 1 ? '' : 's'} from ${d.pipeline}: ${made[0].id}${made.length > 1 ? `-${made[made.length - 1].id}` : ''}`;
      parent.append(exec, 'planned', text).touch();
      files.push(parent.save(), idFile);
      const session = parent.heldBy(exec) ? d.claim_session : 'none';
      return { plan, made, files, message: message('planned', { id: d.id, area: d.area, space: space.name, executor: exec, session }, text) };
    },
  });
  out.set('pushed', pushed);
  show(out, space, result.plan, result.made);
}

function show(out, space, { parent, planned }, made) {
  const d = parent.data;
  const dash = v => (Array.isArray(v) ? v.join(', ') : v) || '-';
  out.set('id', d.id).set('pipeline', d.pipeline).set('planned', made)
    .set('already', [...planned.values()].map(j => ({ id: j.id, step: j.data.step, status: j.data.status })));
  if (!made.length) out.line(`Nothing to plan: every step of ${d.pipeline} already has a job under ${space.name}/${d.id}.`);
  else {
    out.line(`Planned ${made.length} job${made.length === 1 ? '' : 's'} under ${space.name}/${d.id} from ${d.pipeline}:`).line();
    const rows = [['id', 'step', 'depends on', 'review of', 'gate'], ...made.map(m => [m.id, m.step, dash(m.depends_on), m.review_of === 'none' ? '-' : m.review_of, m.gate === 'none' ? '-' : m.gate])];
    const w = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)));
    for (const r of rows) out.line('  ' + r.map((c, i) => c.padEnd(w[i])).join('   ').trimEnd());
  }
  out.next(`solos job show ${d.id}   (its children and their status)`, `solos jobs --ready   (the children that can start now)`);
}
