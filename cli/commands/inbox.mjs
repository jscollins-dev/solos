// solos inbox [<space>[/<area>]] [--for <executor>]: what is waiting for you (or --for someone else):
// questions to answer, reviews to decide, and jobs reserved for you to start. Jobs you already hold are listed
// apart (JSON: holding, not items), so a wake hook that watches items does not wake a second worker on them.
import { listJobs } from '../lib/jobs.mjs';
import { listScope } from '../lib/config.mjs';
import { refresh } from '../lib/session.mjs';
import { Space } from '../lib/space.mjs';
import { isFor } from '../lib/route.mjs';

export const meta = {
  name: 'inbox', summary: 'Shows what waits for you: questions to answer, reviews to decide, jobs reserved for you.',
  usage: 'solos inbox [<space>[/<area>]] [--for <executor>]', freezeCheck: false,
};

const lastLine = (job, kind) => job.body.split('\n').filter(l => l.includes(`(${kind}): `)).pop()?.split(`(${kind}): `)[1] || '';

export async function run(ctx) {
  const { args, out } = ctx;
  const who = typeof args.flags.for === 'string' ? args.flags.for : ctx.executor;
  const { spaces, area } = listScope(args);
  const items = []; const holding = [];
  for (let space of spaces) {
    if (!args.flags.local) refresh(space);
    space = new Space(space.root);
    for (const j of listJobs(space)) {
      const d = j.data;
      if (area && d.area !== area) continue;
      const base = { space: space.name, id: d.id, title: d.title, holder: d.claimed_by };
      if (['waiting', 'blocked'].includes(d.status) && isFor(space, d.waiting_on, who))
        items.push({ ...base, kind: 'question', text: lastLine(j, 'question') || d.next, act: `solos job answer ${d.id} "<answer>"` });
      else if (d.status === 'review' && isFor(space, d.review, who))
        items.push({ ...base, kind: 'review', text: lastLine(j, 'done'), act: `solos job approve ${d.id}   or   solos job return ${d.id} "<what to fix>"` });
      else if (d.claimed_by === who && d.claim_session === 'handoff' && !['waiting', 'blocked'].includes(d.status))
        items.push({ ...base, kind: 'start', text: d.next !== 'none' ? d.next : d.title, act: `solos start ${d.id}` });
      else if (d.claimed_by === who && d.claim_session !== 'handoff' && ['open', 'in-progress'].includes(d.status))
        holding.push({ space: space.name, id: d.id, title: d.title, status: d.status, since: d.claimed_at, next: d.next, act: `solos resume ${d.id}` });
    }
  }
  out.set('for', who).set('items', items).set('holding', holding);
  if (!items.length) out.line(`Nothing waits for ${who}.`);
  const label = { question: 'Question', review: 'Review', start: 'Start' };
  for (const i of items) {
    out.line(`${label[i.kind].padEnd(9)} ${i.id.padEnd(7)} ${i.title}${i.holder !== 'none' && i.kind !== 'start' ? `   (${i.holder})` : ''}`);
    if (i.text) out.line(`          ${i.text}`);
    out.line(`          ${i.act}`);
  }
  // Held jobs are not waiting on anyone; they are listed so an agent that lost its session can find its way back.
  if (holding.length) out.line().line(`${who === ctx.executor ? 'You hold' : `${who} holds`}:`);
  for (const h of holding) out.line(`Holding   ${h.id.padEnd(7)} ${h.title}`).line(`          ${h.act}`);
  out.next('solos job show <id> for the whole job');
}
