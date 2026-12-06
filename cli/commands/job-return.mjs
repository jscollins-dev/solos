// solos job return <id> "<what to fix>": the owner sends a job in review back to its holder.
import { refuse, usage } from '../lib/errors.mjs';
import { changeJob } from '../lib/lifecycle.mjs';
import { nowIso } from '../lib/config.mjs';
import { startExecutor } from '../lib/launch.mjs';
import { assertModelChoice } from '../lib/models.mjs';
import { assertDecider } from '../lib/route.mjs';

export const meta = { name: 'job return', summary: 'Owner: sends a job in review back with what to fix, and starts its agent again.', usage: 'solos job return <id> "<what to fix>" [--model m [--expensive]] [--no-start]', booleans: ['no-start', 'headless', 'no-rex', 'expensive'] };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const fix = args._.slice(1).join(' ').trim();
  if (!args._[0] || !fix) usage('Say what to fix.', meta.usage);
  const model = typeof args.flags.model === 'string' ? args.flags.model : null; // kept on the job
  if (model) assertModelChoice(space, exec, model, args.flags);
  const { job, pushed } = await changeJob(ctx, args._[0], {
    apply: job => {
      const d = job.data;
      assertDecider(space, exec, d.review, 'return it');
      if (d.status !== 'review') refuse(`${d.id} is ${d.status}, not in review.`, 'solos jobs --status review');
      // The holder's old session may be gone or idle, so the job goes back as a reservation for the holder:
      // its next solos start (or solos job work) takes it up with a fresh session and sees this note.
      if (model) job.set('model', model);
      job.set('status', 'in-progress').set('next', fix).append(exec, 'returned', fix).claim(d.claimed_by, 'handoff', nowIso()).touch();
      return { files: [job.save()], event: 'returned', text: fix, for: d.claimed_by };
    },
  });
  const d = job.data;
  out.set('id', d.id).set('status', d.status).set('holder', d.claimed_by).set('pushed', pushed);
  out.line(`Returned ${space.name}/${d.id} to ${d.claimed_by}: ${fix}`);
  if (!args.flags['no-start']) return startExecutor(ctx, space, d.id, d.claimed_by, { mode: args.flags.headless ? 'headless' : 'interactive', noRex: !!args.flags['no-rex'],
    why: `${exec} reviewed your work and returned it with changes to make: "${fix}". Make these changes to the work itself, commit them, then submit again with solos job done.` });
  out.next(`solos job work ${d.id}   (starts ${d.claimed_by} on it again)`, 'solos jobs --status review');
}
