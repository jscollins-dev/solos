// solos who [<space>]: every claimed job, its holder and their last checkpoint.
import { listJobs } from '../lib/jobs.mjs';
import { listClaims, removeClaim } from '../lib/claims.mjs';
import { listScope } from '../lib/config.mjs';
import { refresh } from '../lib/session.mjs';
import { Space } from '../lib/space.mjs';

export const meta = { name: 'who', summary: 'Shows every claimed job: holder, session, since, last checkpoint.', usage: 'solos who [<space>[/<area>]]', freezeCheck: false };

export async function run(ctx) {
  const { args, out } = ctx;
  const { spaces, area } = listScope(args);
  const rows = [];
  for (let space of spaces) {
    if (!args.flags.local) refresh(space); // best effort: show the latest state; --local reads the checkout as is
    space = new Space(space.root); // re-read: the pull may have changed space.json (a new job prefix)
    const all = listJobs(space);
    // Local claim records the job files no longer back are stale (spec: "Finding things").
    for (const rec of listClaims(space.name)) {
      const j = all.find(x => x.id === rec.id);
      if (!j || j.data.claimed_by !== rec.executor || j.data.claim_session !== rec.session) removeClaim(space.name, rec.id);
    }
    const held = all.filter(j => j.claimed && (!area || j.data.area === area)).sort((a, b) => a.data.claimed_at.localeCompare(b.data.claimed_at));
    rows.push(...held.map(j => ({ space: space.name, id: j.id, title: j.data.title, status: j.data.status, holder: j.data.claimed_by,
      session: j.data.claim_session, since: j.data.claimed_at, last_checkpoint: j.lastCheckpoint() })));
  }
  out.set('claims', rows);
  if (!rows.length) out.line('No job is claimed.');
  for (const r of rows) {
    out.line(`${r.id.padEnd(7)} ${r.holder} (session ${r.session}) since ${r.since}, ${r.status}: ${r.title}`);
    out.line(`        last: ${r.last_checkpoint || 'no checkpoint yet'}`);
  }
  out.next('solos jobs --open', 'solos note <id> "..." to leave a holder a message');
}
