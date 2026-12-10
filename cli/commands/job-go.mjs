// solos job go <id> [--stop]: the owner releases a job to the runner (`run: runner`), or stops the release. The runner
// on an executor's machine (solos runner) then works the job and the steps planned from it. Nobody else sets `run`.
import { refuse, usage } from '../lib/errors.mjs';
import { changeJob } from '../lib/lifecycle.mjs';
import { RUN } from '../lib/jobs.mjs';

export const meta = { name: 'job go', summary: 'Owner: releases a job, and the steps planned from it, to the runner; --stop takes it back.', usage: 'solos job go <id> [--stop]', booleans: ['stop'] };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  if (!args._[0]) usage('Which job?', meta.usage);
  space.assertOwner(exec, 'release jobs to the runner');
  const stop = !!args.flags.stop;
  let same = false;
  const { job, pushed } = await changeJob(ctx, args._[0], {
    apply: job => {
      const d = job.data;
      if (['done', 'dropped'].includes(d.status)) refuse(`${d.id} is ${d.status}.`, `Reopen it first: solos job reopen ${d.id} "<why>".`);
      same = stop ? d.run !== RUN : d.run === RUN;
      if (same) refuse(`${d.id} is ${stop ? 'not released' : 'already released'} to the runner.`, `solos job show ${d.id}`);
      if (stop) delete job.data.run; else job.set('run', RUN);
      job.touch();
      return { files: [job.save()], event: 'go', text: stop ? 'release stopped' : 'released to the runner' };
    },
  });
  const d = job.data;
  out.set('id', d.id).set('run', d.run ?? null).set('pushed', pushed);
  out.line(stop ? `${space.name}/${d.id} is no longer released: the runner starts nothing more on it or its steps. A worker already running finishes.`
    : `Released ${space.name}/${d.id} to the runner: it works the job and the steps planned from it.`);
  out.next(stop ? `solos job go ${d.id}   (release it again)` : `solos job show ${d.id}`, 'solos who');
}
