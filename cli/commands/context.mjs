// solos context <id>: everything an executor needs to work a job, from this job's space only, plus the owner's config rules.
import fs from 'node:fs';
import path from 'node:path';
import { findJob } from '../lib/jobs.mjs';
import { configPath } from '../lib/config.mjs';
import { getSection } from '../lib/lifecycle.mjs';
import { refresh } from '../lib/session.mjs';

export const meta = { name: 'context', summary: 'Prints a job with its rules, area and parent: what to read before working.', usage: 'solos context <id>', freezeCheck: false };

// Files under dir, sorted, skipping any that resolve outside root (a symlink out of the space).
function filesIn(dir, root) {
  if (!fs.existsSync(dir)) return [];
  const realRoot = fs.realpathSync(root) + path.sep;
  const outp = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    let real; try { real = fs.realpathSync(p); } catch { continue; }
    if (!real.startsWith(realRoot)) continue;
    if (fs.statSync(real).isDirectory()) outp.push(...filesIn(p, root));
    else outp.push(p);
  }
  return outp;
}

export async function run(ctx) {
  if (!ctx.args.flags.local) refresh(ctx.space); // best effort: show the latest state; --local reads the checkout as is
  const { args, out } = ctx; const space = ctx.space;
  const job = findJob(space, args._[0]); const d = job.data;
  const parts = [];
  const add = (label, text) => parts.push({ path: label, text: text.replace(/\s*$/, '') });
  const addFile = (p, root, prefix = '') => {
    const real = fs.existsSync(p) && fs.realpathSync(p);
    if (real && real.startsWith(fs.realpathSync(root) + path.sep) && fs.statSync(real).isFile())
      add(prefix + path.relative(root, p), fs.readFileSync(real, 'utf8'));
  };
  addFile(job.path, space.root);
  addFile(space.file('AGENTS.md'), space.root);
  for (const p of filesIn(space.file('rules'), space.root)) addFile(p, space.root);
  addFile(space.file('areas', d.area, 'README.md'), space.root);
  if (d.pipeline !== 'none') addFile(space.file('areas', d.area, 'pipelines', d.pipeline, 'README.md'), space.root);
  if (d.parent !== 'none') {
    const parent = findJob(space, d.parent);
    add(`parent ${parent.id} (${parent.rel})`, `Title: ${parent.data.title}\nGoal: ${getSection(parent.body, 'Goal') || '(none)'}${getSection(parent.body, 'Never') ? `\nNever: ${getSection(parent.body, 'Never')}` : ''}`);
  }
  if (d.review_of && d.review_of !== 'none') {
    let work = null; try { work = findJob(space, d.review_of); } catch {}
    if (work) add(`review of ${work.id} (${work.rel})`, `Title: ${work.data.title}\nStatus: ${work.data.status}\nGoal: ${getSection(work.body, 'Goal') || '(none)'}\nLast: ${work.lastCheckpoint() || '(nothing yet)'}`);
  }
  const config = configPath({ required: false });
  if (config) for (const p of filesIn(path.join(config, 'rules'), config)) addFile(p, config, 'config:');
  out.set('id', d.id).set('parts', parts);
  for (const p of parts) out.line(`==> ${p.path} <==`).line(p.text).line();
  out.next(job.claimed ? `solos checkpoint ${d.id} "<what happened>" after each step` : `solos start ${d.id}`);
}
