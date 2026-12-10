// solos job edit <id> [flags]: change a job's fields. Status changes need a push; other edits queue offline.
import { listJobs, jobDir, assertTransition, STATUSES } from '../lib/jobs.mjs';
import { oneLine } from '../lib/frontmatter.mjs';
import { refuse, usage } from '../lib/errors.mjs';
import { changeJob, setSection, setNever, moveJob, assertHolderOrOwner, assertNotAwaitingAnswer } from '../lib/lifecycle.mjs';
import { assertModelChoice } from '../lib/models.mjs';
import { editText } from '../lib/editor.mjs';
import { getSection } from '../lib/lifecycle.mjs';
import { findJob } from '../lib/jobs.mjs';
import fs from 'node:fs';
import { pipelineRel, isPipelineName } from '../lib/pipeline.mjs';
import { resolveDeps, depValue, resolveReviewOf } from '../lib/deps.mjs';
import { checkFlag } from '../lib/proof.mjs';
import { FROM_STEP, isPlanned } from '../lib/allowlist.mjs';

export const meta = {
  name: 'job edit', summary: 'Changes a job: title, next, goal, never, check, priority, status, waiting-on, project, client, review, depends-on, review-of, pipeline.',
  usage: 'solos job edit <id> [--title t] [--next n] [--goal g, or --goal alone to use your editor] [--never n, or --never alone to use your editor] [--check "<command>"|none] [--priority 1-3] [--status s] [--waiting-on w] [--project p] [--client c] [--depends-on id,id|none] [--review-of id|none] [--pipeline name|none] [--review|--no-review] [--model m|none [--expensive]]',
  booleans: ['review', 'no-review', 'expensive'],
};

const FIELDS = ['title', 'next', 'goal', 'never', 'check', 'priority', 'status', 'waiting-on', 'project', 'client', 'review', 'no-review', 'model', 'depends-on', 'review-of', 'pipeline'];

function checkStatus(id, from, to) {
  if (to === 'done') refuse(`job edit does not finish jobs.`, `solos job done ${id} "<outcome>"`);
  if (to === 'dropped') refuse(`job edit does not drop jobs.`, `solos job drop ${id} "<why>"`);
  if (to === 'review') refuse(`job edit does not submit for review.`, `solos job done ${id} "<outcome>" submits it when review is set.`);
  assertTransition(from, to);
  if (from === 'open') refuse(`Starting work is a claim, not an edit.`, `solos start ${id}`);
  if (to === 'open') refuse(`Reopening is the owner's call.`, `solos job reopen ${id} "<why>"`);
}

export async function run(ctx) {
  const { args, out } = ctx; const f = args.flags; const exec = ctx.executor; const space = ctx.space;
  const given = FIELDS.filter(k => k in f);
  if (!args._[0] || !given.length) usage('Nothing to change.', meta.usage);
  if (f.review && f['no-review']) usage('Pass --review or --no-review, not both.');
  if ('priority' in f && !['1', '2', '3'].includes(String(f.priority))) usage('Priority is 1, 2 or 3.');
  if ('status' in f && !STATUSES.includes(f.status)) usage(`"${f.status}" is not a status.`, `Statuses: ${STATUSES.join(', ')}.`);
  for (const k of given) if (f[k] === true && !['review', 'no-review', 'goal', 'never'].includes(k)) usage(`--${k} needs a value.`, meta.usage);
  if (f.goal === true) f.goal = editText(getSection(findJob(space, args._[0]).body, 'Goal') || '', 'goal');
  if (f.never === true) f.never = editText(getSection(findJob(space, args._[0]).body, 'Never') || '', 'never');
  if ('never' in f && !String(f.never).trim()) usage('--never needs text.', meta.usage);
  if ('check' in f) f.check = checkFlag(f.check);

  const { job, pushed } = await changeJob(ctx, args._[0], {
    needsPush: 'status' in f,
    apply: job => {
      const d = job.data; const id = d.id;
      if (d.status === 'done' || d.status === 'dropped') refuse(`${id} is ${d.status}; finished jobs are not edited.`, `${space.owner} can reopen it first: solos job reopen ${id} "<why>".`);
      const unclaimedOpen = !job.claimed && d.status === 'open';
      if (!(unclaimedOpen && space.canClaim(exec, d.area))) assertHolderOrOwner(space, job, exec, 'edit it');
      // Turning review off would let a worker skip the owner's check.
      if (f['no-review']) space.assertOwner(exec, 'turn review off');
      // A holder may add a check to a job that has none, but not change or clear one that is set: that is the gate.
      // The supervisor is not named here: the CLI lets only the holder or the owner edit a job, so it is the owner's.
      if ('check' in f && d.check && d.check !== 'none' && f.check !== d.check) space.assertOwner(exec, 'change or clear a check that is set');
      // A set pipeline is what binds the job to its gates, so only the owner swaps or clears it.
      if ('pipeline' in f && d.pipeline && d.pipeline !== 'none' && String(f.pipeline) !== d.pipeline) space.assertOwner(exec, 'change or clear a pipeline that is set');
      // Only the owner clears one, so with step children there a "first" pipeline could adopt one the owner gave a child.
      if ('pipeline' in f && (!d.pipeline || d.pipeline === 'none') && String(f.pipeline) !== 'none' && listJobs(space).some(c => c.data.parent === d.id && isPlanned(c.data)))
        space.assertOwner(exec, `set a pipeline on ${d.id}, which has jobs planned from steps`);
      if ('status' in f || 'waiting-on' in f) assertNotAwaitingAnswer(space, job, exec, 'change its status or what it waits on');
      // A holder cannot make itself the one the job waits on: it would answer its own question.
      if ('waiting-on' in f && !space.isOwner(exec) && f['waiting-on'] === exec)
        refuse(`${exec} cannot make itself what ${d.id} waits on.`, `Wait on ${space.owner}: solos job edit ${d.id} --status waiting --waiting-on ${space.owner}.`);
      const changed = [];
      const was = { ...d };
      if ('status' in f && f.status !== d.status) { checkStatus(id, d.status, f.status); job.set('status', f.status); changed.push('status'); }
      const waits = ['waiting', 'blocked'].includes(d.status);
      if ('waiting-on' in f) {
        if (!waits) refuse(`waiting_on is only for waiting or blocked jobs; ${id} is ${d.status}.`, `Add --status waiting or --status blocked.`);
        job.set('waiting_on', f['waiting-on']); changed.push('waiting_on');
      } else if (waits && d.waiting_on === 'none') {
        refuse(`A ${d.status} job needs to say what it waits on.`, `Add --waiting-on "<who or what>".`);
      } else if (!waits && d.waiting_on !== 'none') job.set('waiting_on', 'none');
      if ('title' in f) {
        job.set('title', f.title);
        job.body = job.body.replace(new RegExp(`^# ${id}, .*$`, 'm'), `# ${id}, ${oneLine(f.title)}`);
        changed.push('title');
      }
      if ('next' in f) { job.set('next', f.next); changed.push('next'); }
      if ('check' in f) { job.set('check', f.check); changed.push('check'); }
      if ('priority' in f) { job.set('priority', String(f.priority)); changed.push('priority'); }
      if (f.review) { job.set('review', space.owner); changed.push('review'); }
      if (f['no-review']) { job.set('review', 'none'); changed.push('review'); }
      if ('model' in f) { assertModelChoice(space, exec, String(f.model), f); job.set('model', String(f.model)); changed.push('model'); }
      if ('goal' in f) { job.body = setSection(job.body, 'Goal', String(f.goal)); changed.push('goal'); }
      if ('never' in f) { job.body = setNever(job.body, String(f.never)); changed.push('never'); }
      if ('project' in f) { job.set('project', f.project); changed.push('project'); }
      if ('client' in f) { job.set('client', f.client); changed.push('client'); }
      // Checked here, after the pull, so a cycle made by someone else's edit meanwhile is seen.
      if ('depends-on' in f) { job.set('depends_on', depValue(resolveDeps(space, f['depends-on'], id))); changed.push('depends_on'); }
      if ('pipeline' in f) {
        const name = String(f.pipeline);
        if (name !== 'none' && !(isPipelineName(name) && fs.existsSync(space.file(pipelineRel(d.area, name)))))
          refuse(`No pipeline "${name}" in the ${d.area} area.`, `Pipelines are folders in areas/${d.area}/pipelines/, each with a README.md.`);
        job.set('pipeline', name); changed.push('pipeline');
      }
      if ('review-of' in f) { job.set('review_of', resolveReviewOf(space, f['review-of'], id)); changed.push('review_of'); }
      // A planned child's gates are in these fields, so only the owner changes them. Nothing is saved yet.
      const gated = isPlanned(was) ? FROM_STEP.filter(k => job.data[k] !== was[k]) : [];
      if (gated.length) space.assertOwner(exec, `change ${gated.join(', ')} of ${id}, planned from step ${was.step}`);
      job.touch();
      const files = moveJob(job, jobDir(space, d));
      const text = changed.includes('status') ? `status ${d.status}` : changed.join(', ');
      return { files, event: 'edited', text };
    },
  });
  const d = job.data;
  out.set('id', d.id).set('path', job.rel).set('pushed', pushed).set('job', d);
  out.line(`Edited ${space.name}/${d.id}: ${d.title}`);
  out.line(`Status: ${d.status}${d.waiting_on !== 'none' ? ` (waiting on ${d.waiting_on})` : ''}   Priority: ${d.priority}   File: ${job.rel}`);
  if (!pushed) out.line('Not pushed yet: the commit is queued locally.');
  if (!pushed) out.next('solos sync when back online');
  out.next(`solos job show ${d.id}`);
}
