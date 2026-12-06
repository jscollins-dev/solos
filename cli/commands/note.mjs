// solos note <id> "<text>": anyone leaves a note on a job. Changes neither status nor claim. Queues offline.
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob, normalizeId } from '../lib/jobs.mjs';
import { usage } from '../lib/errors.mjs';

export const meta = { name: 'note', summary: 'Leaves a note on any job. Works offline.', usage: 'solos note <id> "<text>"' };

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const exec = ctx.executor;
  const text = args._.slice(1).join(' ').trim();
  if (!args._[0] || !text) usage('A note needs a job id and text.', meta.usage);
  const id = normalizeId(space, args._[0]);
  const { pushed } = await transact(space, {
    needsPush: false,
    attempt: () => {
      const job = findJob(space, id); const d = job.data;
      job.append(exec, 'note', text);
      const session = d.claimed_by === exec ? d.claim_session : 'none';
      return { files: [job.save()], message: message('note', { id, area: d.area, space: space.name, executor: exec, session }, text) };
    },
  });
  out.set('id', id).set('pushed', pushed);
  out.line(`Note on ${space.name}/${id} ${pushed ? 'saved and pushed' : 'saved locally, not pushed (offline)'}.`);
  out.next(pushed ? `solos show ${id}` : 'solos sync when back online');
}
