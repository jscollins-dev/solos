// solos space prefix <space> <letters>: the owner changes a space's job prefix and renames its jobs to match
// (J113 becomes W113; numbers stay). Refuses a prefix another space uses, and while any job is claimed.
// Old commits keep the old ids; history is not rewritten.
import fs from 'node:fs';
import path from 'node:path';
import { findSpace } from '../lib/config.mjs';
import { listJobs } from '../lib/jobs.mjs';
import { depIds, depValue, reviewOf } from '../lib/deps.mjs';
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { refuse, usage } from '../lib/errors.mjs';
import { checkPrefix, conflicts, editSpaces } from '../lib/spaces.mjs';
import { Space } from '../lib/space.mjs';

export const meta = { name: 'space prefix', summary: "Owner: changes a space's job prefix and renames its jobs.", usage: 'solos space prefix <space> <letters>' };

export async function run(ctx) {
  const { args, out } = ctx; const exec = ctx.executor; const config = ctx.config;
  if (!args._[0] || !args._[1]) usage('Name the space and the new prefix.', meta.usage);
  const space = findSpace(args._[0]);
  space.assertOwner(exec, 'change the job prefix');
  const to = String(args._[1]).toUpperCase();
  checkPrefix(to);
  const from = space.prefix;
  if (to === from) refuse(`${space.name} already uses ${to}.`);
  const problems = conflicts(config, { prefix: to, self: space.name });
  if (problems.length) refuse(problems.join(' '), '`solos space list` shows the prefixes in use.');

  const { pushed, result } = await transact(space, {
    needsPush: true,
    attempt: () => {
      const s = new Space(space.root); // fresh after the rebase
      const jobs = listJobs(s);
      const held = jobs.filter(j => j.claimed);
      if (held.length) refuse(`Jobs are claimed: ${held.map(j => j.id).join(', ')}.`, 'Wait until they end, or drop them, then try again.');
      const rename = id => id.startsWith(from) && /^\d+$/.test(id.slice(from.length)) ? to + id.slice(from.length) : id;
      const touched = [];
      for (const j of jobs) {
        const oldId = j.id; const newId = rename(oldId); const oldPath = j.path;
        j.data.id = newId;
        if (j.data.parent && j.data.parent !== 'none') j.data.parent = rename(j.data.parent);
        if ('depends_on' in j.data) j.data.depends_on = depValue(depIds(j.data).map(rename));
        if (reviewOf(j.data)) j.data.review_of = rename(reviewOf(j.data));
        j.body = j.body.replace(new RegExp(`^# ${oldId},`, 'm'), `# ${newId},`);
        j.path = path.join(path.dirname(oldPath), newId + path.basename(oldPath).slice(oldId.length));
        j.save();
        if (j.path !== oldPath) fs.rmSync(oldPath);
        touched.push(oldPath, j.path);
      }
      const sj = s.file('space.json');
      const json = JSON.parse(fs.readFileSync(sj, 'utf8')); json.job_prefix = to;
      fs.writeFileSync(sj, JSON.stringify(json, null, 2) + '\n');
      return { count: jobs.length, files: [...new Set([...touched, sj])], message: message('prefix', { id: 'none', area: 'none', space: s.name, executor: exec }, `${from} to ${to}`) };
    },
  });
  await editSpaces(config, exec, `Record ${space.name}'s job prefix ${to}`, list => {
    const e = list.find(x => x.name === space.name); if (e) e.prefix = to;
  });
  out.set('space', space.name).set('from', from).set('to', to).set('renamed', result.count).set('pushed', pushed);
  out.line(`${space.name} now uses ${to}: ${result.count} job(s) renamed (${from}12 is now ${to}12). Old commits keep the old ids.`);
  out.next(`solos jobs ${space.name}`);
}
