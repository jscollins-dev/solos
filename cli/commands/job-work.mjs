// solos job work <id> [--by <executor>] [--headless] [--no-rex]: the owner starts an agent on a job.
// Reserves the job for the executor (as a handoff does), then starts the executor from its launch entry in
// executors.json with one prompt, in a Rex tab on the executor's machine, as its own user, in its own checkout.
// The agent's `solos start` turns the reservation into its claim. Without Rex, prints the command to run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { transact } from '../lib/txn.mjs';
import { message } from '../lib/events.mjs';
import { findJob, listJobs, OPEN_STATUSES } from '../lib/jobs.mjs';
import { nowIso } from '../lib/config.mjs';
import { checkFreeze } from '../lib/freeze.mjs';
import { refuse, usage } from '../lib/errors.mjs';
import { refresh } from '../lib/session.mjs';

export const meta = {
  name: 'job work', booleans: ['headless', 'no-rex'],
  summary: 'Owner: reserves a job for an executor and starts it there, in a Rex tab when Rex is available.',
  usage: 'solos job work <id> [--by <executor>] [--headless] [--no-rex]',
};

const machineOf = e => e.split('@')[1] || '';
// Runs the agent in the executor's checkout: ~ in the path means the executor's home, not the launcher's.
const IN_DIR = 'd=$1; shift; case $d in "~/"*) d=$HOME/${d#"~/"};; esac; cd "$d" && exec "$@"';

export async function run(ctx) {
  const { args, out } = ctx; const space = ctx.space; const me = ctx.executor;
  const idArg = args._[0];
  if (!idArg) usage('Which job?', meta.usage);
  space.assertOwner(me, 'start agents on jobs');
  refresh(space);

  const area = findJob(space, idArg).data.area;
  const by = typeof args.flags.by === 'string' ? args.flags.by : pickExecutor(space, area);
  const entry = space.executors[by];
  if (!entry) refuse(`${by} is not in ${space.name}'s executors.json.`, 'Pass --by with one of: ' + (Object.keys(space.executors).join(', ') || 'none listed'));
  space.assertCanClaim(by, area);
  checkFreeze(by);
  const mode = args.flags.headless ? 'headless' : 'interactive';

  // Reserve: an open, unclaimed job becomes claimed_by <by> with claim_session "handoff".
  const pre = findJob(space, idArg).data;
  const again = pre.claimed_by === by && pre.claim_session === 'handoff'; // already reserved: just start it again
  const { pushed, result } = again ? { pushed: true, result: { job: findJob(space, idArg) } } : await transact(space, {
    needsPush: true,
    attempt: () => {
      const job = findJob(space, idArg); const d = job.data;
      if (job.claimed) refuse(`${d.id} is held by ${d.claimed_by}.`, d.claimed_by === by ? `It is already working; look for its tab, or it runs solos resume ${d.id}.` : `solos who; the owner can move it with solos take ${d.id} "<why>".`);
      if (d.status !== 'open') refuse(`${d.id} is ${d.status}, not open.`, `solos job show ${d.id}`);
      const max = Number(entry.max_workers ?? 1);
      const busy = listJobs(space).filter(j => j.data.claimed_by === by && OPEN_STATUSES.includes(j.data.status)).length;
      if (busy >= max) refuse(`${by} already has ${busy} job(s), its max_workers is ${max}.`, `solos who; wait for one to end, or raise max_workers in executors.json.`);
      job.append(me, 'reserved', `for ${by}`).claim(by, 'handoff', nowIso()).touch();
      return { job, files: [job.save()], message: message('reserved', { id: d.id, area: d.area, space: space.name, executor: me }, `for ${by}`) };
    },
  });
  const job = result.job; const id = job.id;
  out.set('id', id).set('by', by).set('mode', mode).set('pushed', pushed);
  out.line(`${space.name}/${id} is reserved for ${by}.`);

  const launch = entry[mode];
  if (!Array.isArray(launch) || !launch.length) {
    out.set('launched', false);
    out.line(`${by} has no ${mode} launch entry, so it picks the job up itself on its next wake.`);
    return out.next(`${by} runs: solos start ${id}`, `solos who`);
  }

  const prompt = `You are working job ${space.name}/${id}. Run \`solos start ${id}\`, then \`solos context ${id}\`, and follow what they print.`;
  const agent = launch.map(a => a.replaceAll('{prompt}', prompt).replaceAll('{id}', id).replaceAll('{space}', space.name));
  const remote = machineOf(by) !== machineOf(me);
  const asUser = entry.user && (remote || entry.user !== os.userInfo().username) ? entry.user : null;
  const cmd = [...(asUser ? ['sudo', '-u', asUser, '-H', '--'] : []), 'bash', '-lc', IN_DIR, 'solos-work', checkoutPath(ctx, space), ...agent];
  const host = remote ? (entry.host || machineOf(by)) : null;
  out.set('command', cmd).set('host', host);

  const rex = args.flags['no-rex'] ? null : rexBin();
  if (!rex) {
    out.set('launched', false);
    out.line(`Start it ${host ? `on ${host} ` : ''}with:`).line('  ' + cmd.map(quote).join(' '));
    return out.next(`solos who`);
  }
  const S = host ? ['-S', host] : [];
  const rx = a => execFileSync(rex, [...S, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const sessions = rx(['session', 'ls', '--json']);
    if (!sessionNames(sessions).includes(space.name)) rx(['session', 'new', space.name]);
    rx(['window', 'new', '-s', space.name, id, '--focus=false', '--shell=none', '-c', '/', ...(mode === 'headless' ? ['--keep-open'] : []), '--', ...cmd]);
  } catch (e) {
    refuse(`Rex could not open the tab${host ? ` on ${host}` : ''}: ${String(e.stderr || e.message).trim().split('\n')[0]}`,
      `The job stays reserved for ${by}. Retry solos job work ${id}, or run --no-rex to get the command.`, 4);
  }
  out.set('launched', true);
  out.line(`Started ${by} (${mode}) in Rex: session ${space.name}, tab ${id}${host ? `, on ${host}` : ''}.`);
  out.next(`watch it in the Rex app: ${host ? `host ${host}, ` : ''}session ${space.name}, tab ${id}`, `solos who`, `solos job show ${id}`);
}

// With no --by: the one executor (not the owner) that may claim the area and has a launch entry.
function pickExecutor(space, area) {
  const fit = Object.entries(space.executors).filter(([e, v]) => !space.isOwner(e) && space.canClaim(e, area) && (v.interactive || v.headless)).map(([e]) => e);
  if (fit.length === 1) return fit[0];
  refuse(fit.length ? `More than one executor can take ${area} jobs: ${fit.join(', ')}.` : `No executor with a launch entry can take ${area} jobs.`, 'Pass --by <executor>.', 2);
}

// The checkout path from spaces.json as written (so ~ stays the executor's home), else this machine's path.
function checkoutPath(ctx, space) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ctx.config, 'spaces.json'), 'utf8')).spaces || [];
    const s = raw.find(x => x.name === space.name);
    if (s?.path) return s.path;
  } catch {}
  return space.root;
}

function rexBin() {
  if (process.env.SOLOS_REX) return process.env.SOLOS_REX;
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    const f = path.join(d, 'rex');
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch {}
  }
  return null;
}

function sessionNames(json) {
  try {
    const j = JSON.parse(json); const list = Array.isArray(j) ? j : j.sessions || [];
    return list.map(s => s.label || s.name).filter(Boolean);
  } catch { return []; }
}

const quote = s => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
