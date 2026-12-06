// solos jobs [filters]: list jobs, by priority then id.
import { listJobs, OPEN_STATUSES } from '../lib/jobs.mjs';
import { refresh } from '../lib/session.mjs';

export const meta = {
  name: 'jobs', summary: 'Lists jobs: id, status, priority, area, holder, title.',
  usage: 'solos jobs [--open] [--status s] [--area a] [--mine] [--claimed]',
  booleans: ['open', 'mine', 'claimed'], freezeCheck: false,
};

export async function run(ctx) {
  if (!ctx.args.flags.local) refresh(ctx.space); // best effort: show the latest state; --local reads the checkout as is
  const { args, out } = ctx; const f = args.flags; const space = ctx.space;
  const num = j => Number(j.id.slice(space.prefix.length));
  let jobs = listJobs(space);
  if (f.open) jobs = jobs.filter(j => OPEN_STATUSES.includes(j.data.status));
  if (f.status) jobs = jobs.filter(j => [].concat(f.status).includes(j.data.status));
  if (f.area) jobs = jobs.filter(j => j.data.area === f.area);
  if (f.claimed) jobs = jobs.filter(j => j.claimed);
  if (f.mine) { const exec = ctx.executor; jobs = jobs.filter(j => j.data.claimed_by === exec); }
  jobs.sort((a, b) => Number(a.data.priority) - Number(b.data.priority) || num(a) - num(b));
  out.set('jobs', jobs.map(j => ({ ...j.data, path: j.rel })));
  if (!jobs.length) out.line('No jobs match.');
  for (const j of jobs) {
    const d = j.data;
    out.line(`${d.id.padEnd(7)} ${d.status.padEnd(11)} p${d.priority}  ${d.area.padEnd(14)} ${(j.claimed ? d.claimed_by : '-').padEnd(18)} ${d.title}`);
  }
  out.next(jobs.some(j => j.data.status === 'open') ? 'solos start <id> to claim an open job' : 'solos job new --area <area> "<title>"', 'solos job show <id>');
}
