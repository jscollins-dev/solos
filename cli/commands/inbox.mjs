// solos inbox [<space>[/<area>]] [--for <executor>]: what is waiting for you (or --for someone else):
// questions to answer, reviews to decide, and jobs reserved for you to start. Jobs you already hold are listed
// apart (JSON: holding, not items), so a wake hook that watches items does not wake a second worker on them.
// So are jobs reserved for you whose dependencies are not done yet (JSON: not_ready): starting them is refused.
// The owner also gets jobs stuck on a dropped dependency, since only the owner can unstick them.
import { listJobs } from '../lib/jobs.mjs';
import { listScope } from '../lib/config.mjs';
import { refresh } from '../lib/session.mjs';
import { Space } from '../lib/space.mjs';
import { isFor } from '../lib/route.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { git } from '../lib/git.mjs';
import { stateDir } from '../lib/config.mjs';
import { parseTrailers } from '../lib/events.mjs';
import { readiness, statusMap, notReadyText } from '../lib/deps.mjs';

// Answers relays recorded for the owner since the owner last ran inbox, from the commits (Relayed-for:), so a
// misquote is seen. The last-seen time is kept per space in the owner's state folder.
function relayedSince(space, seen) {
  const log = git(space.root, ['log', ...(seen ? [`--since=${seen}`] : ['-n', '50']), '--format=%cI%x1f%B%x1e'], { allowFail: true }) || '';
  return log.split('\x1e').map(r => r.trim()).filter(Boolean).map(r => { const [at, body] = r.split('\x1f'); return { at, body, t: parseTrailers(body) }; })
    .filter(c => c.t.relayedFor && (!seen || new Date(c.at) > new Date(seen)))
    .map(c => ({ space: space.name, id: c.t.job, by: c.t.executor, at: c.at, text: c.body.split('\n')[0].replace(/^Answer \S+: /, '') }));
}

export const meta = {
  name: 'inbox', summary: 'Shows what waits for you: questions to answer, reviews to decide, jobs reserved for you.',
  usage: 'solos inbox [<space>[/<area>]] [--for <executor>]', freezeCheck: false,
};

const lastLine = (job, kind) => job.body.split('\n').filter(l => l.includes(`(${kind}): `)).pop()?.split(`(${kind}): `)[1] || '';

export async function run(ctx) {
  const { args, out } = ctx;
  const who = typeof args.flags.for === 'string' ? args.flags.for : ctx.executor;
  const { spaces, area } = listScope(args);
  const items = []; const holding = []; const relayed = []; const notReady = [];
  const seenFile = path.join(stateDir(), 'relayed-seen.json');
  const seen = fs.existsSync(seenFile) ? JSON.parse(fs.readFileSync(seenFile, 'utf8')) : {};
  const mine = who === ctx.executor; let seenNow = false;
  for (let space of spaces) {
    if (!args.flags.local) refresh(space);
    space = new Space(space.root);
    if (space.isOwner(who)) { relayed.push(...relayedSince(space, seen[space.name])); if (mine) { seen[space.name] = new Date().toISOString(); seenNow = true; } }
    const jobs = listJobs(space); const statuses = statusMap(jobs);
    for (const j of jobs) {
      const d = j.data;
      if (area && d.area !== area) continue;
      const r = readiness(d, statuses);
      const base = { space: space.name, id: d.id, title: d.title, holder: d.claimed_by };
      if (['waiting', 'blocked'].includes(d.status) && isFor(space, d.waiting_on, who))
        items.push({ ...base, kind: 'question', text: lastLine(j, 'question') || d.next, act: `solos job answer ${d.id} "<answer>"` });
      else if (d.status === 'review' && isFor(space, d.review, who))
        items.push({ ...base, kind: 'review', text: lastLine(j, 'done'), act: `solos job approve ${d.id}   or   solos job return ${d.id} "<what to fix>"` });
      else if (d.status === 'open' && !r.ready && r.stuck && space.isOwner(who))
        items.push({ ...base, kind: 'stuck', text: notReadyText(d.id, r), act: `solos job edit ${d.id} --depends-on <ids>|none (or --review-of), or reopen the dropped job` });
      else if (d.claimed_by === who && d.claim_session === 'handoff' && d.status === 'open' && !r.ready)
        notReady.push({ space: space.name, id: d.id, title: d.title, text: notReadyText(d.id, r) });
      else if (d.claimed_by === who && d.claim_session === 'handoff' && !['waiting', 'blocked'].includes(d.status))
        items.push({ ...base, kind: 'start', text: d.next !== 'none' ? d.next : d.title, act: `solos start ${d.id}` });
      else if (d.claimed_by === who && d.claim_session !== 'handoff' && ['open', 'in-progress'].includes(d.status))
        holding.push({ space: space.name, id: d.id, title: d.title, status: d.status, since: d.claimed_at, next: d.next, act: `solos resume ${d.id}` });
    }
  }
  if (seenNow) { fs.mkdirSync(path.dirname(seenFile), { recursive: true }); fs.writeFileSync(seenFile, JSON.stringify(seen, null, 2) + '\n'); }
  out.set('for', who).set('items', items).set('holding', holding).set('relayed', relayed).set('not_ready', notReady);
  if (!items.length) out.line(`Nothing waits for ${who}.`);
  const label = { question: 'Question', review: 'Review', start: 'Start', stuck: 'Stuck' };
  for (const i of items) {
    out.line(`${label[i.kind].padEnd(9)} ${i.id.padEnd(7)} ${i.title}${i.holder !== 'none' && i.kind !== 'start' ? `   (${i.holder})` : ''}`);
    if (i.text) out.line(`          ${i.text}`);
    out.line(`          ${i.act}`);
  }
  if (relayed.length) out.line().line('Answers relayed for you since you last looked (check they are what you said):');
  for (const r of relayed) out.line(`Relayed   ${r.id.padEnd(7)} by ${r.by}, ${r.at.slice(0, 16).replace('T', ' ')}: ${r.text}`);
  // Held jobs are not waiting on anyone; they are listed so an agent that lost its session can find its way back.
  if (holding.length) out.line().line(`${who === ctx.executor ? 'You hold' : `${who} holds`}:`);
  for (const h of holding) out.line(`Holding   ${h.id.padEnd(7)} ${h.title}`).line(`          ${h.act}`);
  if (notReady.length) out.line().line('Reserved for you, not ready yet (their dependencies are not done):');
  for (const n of notReady) out.line(`Later     ${n.id.padEnd(7)} ${n.title}`).line(`          ${n.text}`);
  out.next('solos job show <id> for the whole job');
}
