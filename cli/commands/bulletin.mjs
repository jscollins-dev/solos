// solos bulletin: what happened in the space, from the Via: solos commits, newest first.
import { usage } from '../lib/errors.mjs';
import { readEvents } from '../lib/lifecycle.mjs';
import { refresh } from '../lib/session.mjs';

export const meta = { name: 'bulletin', summary: 'Lists solos events from the space history, newest first.', usage: 'solos bulletin [--since YYYY-MM-DD] [--area a]', freezeCheck: false };

export async function run(ctx) {
  if (!ctx.args.flags.local) refresh(ctx.space); // best effort: show the latest state; --local reads the checkout as is
  const { args, out } = ctx; const f = args.flags; const space = ctx.space;
  if (f.since && !/^\d{4}-\d\d-\d\d$/.test(f.since)) usage('--since takes a date, YYYY-MM-DD.');
  let events = readEvents(space).map(e => ({ ...e, day: e.date.slice(0, 10) }));
  if (f.since) events = events.filter(e => e.day >= f.since);
  if (f.area) events = events.filter(e => e.area === f.area);
  out.set('events', events.map(e => ({ date: e.date, event: e.event, job: e.job, area: e.area, executor: e.executor, subject: e.subject })));
  if (!events.length) out.line('No events.');
  for (const e of events) out.line(`${e.day}  ${(e.event || '').padEnd(10)} ${(e.job || '').padEnd(7)} ${(e.executor || '').padEnd(18)} ${e.subject}`);
  out.next('solos who', 'solos jobs --open');
}
