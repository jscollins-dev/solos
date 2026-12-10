// solos jobs [<space>[/<area>]] [filters]: list jobs, by space, then priority, then id.
import { listJobs, released, OPEN_STATUSES } from '../lib/jobs.mjs';
import { listScope } from '../lib/config.mjs';
import { refresh } from '../lib/session.mjs';
import { Space } from '../lib/space.mjs';
import { readiness, statusMap } from '../lib/deps.mjs';

export const meta = {
  name: 'jobs', summary: 'Lists jobs in every space here, one space (bakery) or one area (bakery/marketing).',
  usage: 'solos jobs [<space>[/<area>]] [--open] [--status s] [--area a] [--mine] [--claimed] [--ready]',
  booleans: ['open', 'mine', 'claimed', 'ready'], freezeCheck: false,
};

export async function run(ctx) {
  const { args, out } = ctx; const f = args.flags;
  const { spaces, area } = listScope(args);
  const many = spaces.length > 1;
  const rows = [];
  for (let space of spaces) {
    if (!f.local) refresh(space); // best effort: show the latest state; --local reads the checkout as is
    space = new Space(space.root); // re-read: the pull may have changed space.json (a new job prefix)
    const num = j => Number(j.id.slice(space.prefix.length));
    let jobs = listJobs(space); const all = jobs;
    const statuses = statusMap(jobs);
    const ready = new Map(jobs.map(j => [j.id, readiness(j.data, statuses)]));
    // Ready: open, with every dependency done (and for a review, the work there), so it can be started now.
    if (f.ready) jobs = jobs.filter(j => j.data.status === 'open' && ready.get(j.id).ready);
    if (f.open) jobs = jobs.filter(j => OPEN_STATUSES.includes(j.data.status));
    if (f.status) jobs = jobs.filter(j => [].concat(f.status).includes(j.data.status));
    if (area || f.area) jobs = jobs.filter(j => j.data.area === (area || f.area));
    if (f.claimed) jobs = jobs.filter(j => j.claimed);
    if (f.mine) { const exec = ctx.executor; jobs = jobs.filter(j => j.data.claimed_by === exec); }
    jobs.sort((a, b) => Number(a.data.priority) - Number(b.data.priority) || num(a) - num(b));
    if (many && jobs.length) out.line(`${space.name}`);
    for (const j of jobs) {
      const d = j.data;
      const r = ready.get(j.id);
      const mark = ['done', 'dropped'].includes(d.status) || r.ready ? '' : r.stuck ? `   [stuck: ${r.waiting.filter(x => x.status === 'dropped' || x.status === 'missing').map(x => `${x.id} ${x.status}`).join(', ')}]` : `   [not ready: waits on ${r.waiting.map(x => x.id).join(', ')}]`;
      const of = d.review_of && d.review_of !== 'none' ? `   [review of ${d.review_of}]` : '';
      const run = released(space, j, all);
      rows.push({ space: space.name, ...d, path: j.rel, ready: r.ready, stuck: r.stuck, waits_on_jobs: r.waiting, released: run });
      out.line(`${many ? '  ' : ''}${d.id.padEnd(7)} ${d.status.padEnd(11)} p${d.priority}  ${d.area.padEnd(14)} ${(j.claimed ? d.claimed_by : '-').padEnd(18)} ${d.title}${of}${run ? '   [runner]' : ''}${mark}`);
    }
  }
  out.set('jobs', rows);
  if (!rows.length) out.line('No jobs match.');
  out.next(rows.some(j => j.status === 'open') ? 'solos job work <id> to start an agent on an open job, or solos start <id> to claim it' : 'solos job new <space>/<area> "<title>"', 'solos job show <id>');
}
